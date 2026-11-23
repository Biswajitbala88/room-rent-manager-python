import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import create_async_engine

from app.config import settings
from app.database import engine as local_engine, AsyncSessionLocal, Base
from app.models.sync_log import SyncLog
# Imported so Base.metadata.tables is populated for every table this module
# looks up dynamically by name, regardless of what else has already loaded.
from app.models.user import User  # noqa: F401
from app.models.room import Room  # noqa: F401
from app.models.tenant import Tenant  # noqa: F401
from app.models.invoice import Invoice  # noqa: F401
from app.models.transaction import Transaction  # noqa: F401

logger = logging.getLogger("sync")

# Dependency order matters: a table may only be synced after every table it has a
# foreign key into has already been synced. `users` is self-referential
# (parent_id -> users.id) so it gets special two-pass handling in _sync_users.
TABLE_ORDER = ["users", "rooms", "tenants", "invoices", "transactions"]


class SyncError(Exception):
    pass


async def _clear_local_tables(conn) -> None:
    """Empty the local copies before re-inserting from remote. This is what makes
    repeated syncs safe/idempotent: rather than merging row-by-row (which can still
    collide on unique constraints like email when local and remote have diverged,
    e.g. stale local seed data reusing an email under a different id), each sync
    makes the local tables an exact mirror of remote.

    Uses DELETE rather than TRUNCATE: TRUNCATE needs an ACCESS EXCLUSIVE lock, which
    would block on (and deadlock against) any other request whose FastAPI dependency
    session still has an open read transaction on these tables (e.g. the auth
    dependency's own `users` lookup for this very request) for as long as the request
    is in flight. DELETE only takes row-level locks and is MVCC-compatible with
    concurrent readers, so it can't block on itself like that. Deletes go in reverse
    dependency order so no FK is ever violated."""
    for table_name in reversed(TABLE_ORDER):
        await conn.execute(text(f"DELETE FROM {table_name}"))


async def _reset_sequence(conn, table_name: str) -> None:
    await conn.execute(
        text(
            f"SELECT setval(pg_get_serial_sequence(:table, 'id'), "
            f"COALESCE((SELECT MAX(id) FROM {table_name}), 1))"
        ).bindparams(table=table_name)
    )


async def _fetch_remote_rows(remote_conn, table_name: str) -> list[dict]:
    table = Base.metadata.tables[table_name]
    # Check what columns exist in the remote database for this table to support syncing
    # older schema versions.
    res = await remote_conn.execute(
        text("SELECT column_name FROM information_schema.columns WHERE table_name = :table_name AND table_schema = 'public'"),
        {"table_name": table_name}
    )
    remote_columns = {r[0] for r in res.fetchall()}
    
    # Fallback to local columns if remote query returned empty
    if not remote_columns:
        remote_columns = {c.name for c in table.columns}

    # Select only the columns that exist in the remote schema
    select_columns = [table.c[col_name] for col_name in remote_columns if col_name in table.c]
    
    result = await remote_conn.execute(select(*select_columns))
    rows = []
    for row in result.fetchall():
        row_dict = dict(row._mapping)
        # Populate defaults for columns present in the local table but missing remotely
        for c in table.columns:
            if c.name not in row_dict:
                default_val = None
                if c.default is not None:
                    default_val = c.default.arg if not callable(c.default.arg) else None
                if default_val is None:
                    type_str = str(c.type).upper()
                    if "BOOL" in type_str:
                        default_val = False
                    elif any(k in type_str for k in ("NUMERIC", "INT", "FLOAT", "DECIMAL")):
                        default_val = 0
                row_dict[c.name] = default_val
        rows.append(row_dict)
    return rows


async def _upsert_rows(local_conn, table_name: str, rows: list[dict]) -> None:
    if not rows:
        return
    table = Base.metadata.tables[table_name]
    stmt = pg_insert(table).values(rows)
    update_cols = {c.name: stmt.excluded[c.name] for c in table.columns if c.name != "id"}
    stmt = stmt.on_conflict_do_update(index_elements=["id"], set_=update_cols)
    await local_conn.execute(stmt)


async def _sync_users(remote_conn, local_conn) -> int:
    """Two-pass sync: insert every user with parent_id temporarily NULL (so the
    self-referential FK can never fail regardless of row order), then backfill
    the real parent_id values once every row exists."""
    rows = await _fetch_remote_rows(remote_conn, "users")
    if not rows:
        return 0

    table = Base.metadata.tables["users"]
    pass1_rows = [{**row, "parent_id": None} for row in rows]
    stmt = pg_insert(table).values(pass1_rows)
    update_cols = {c.name: stmt.excluded[c.name] for c in table.columns if c.name not in ("id", "parent_id")}
    stmt = stmt.on_conflict_do_update(index_elements=["id"], set_=update_cols)
    await local_conn.execute(stmt)

    for row in rows:
        if row["parent_id"] is not None:
            await local_conn.execute(
                table.update().where(table.c.id == row["id"])
                # Pass updated_at explicitly, or the column's onupdate=now() would
                # overwrite the copied value and make the row look locally edited.
                .values(parent_id=row["parent_id"], updated_at=row["updated_at"])
            )

    await _reset_sequence(local_conn, "users")
    return len(rows)


async def _sync_table(remote_conn, local_conn, table_name: str) -> int:
    rows = await _fetch_remote_rows(remote_conn, table_name)
    await _upsert_rows(local_conn, table_name, rows)
    if rows:
        await _reset_sequence(local_conn, table_name)
    return len(rows)


async def _create_log(triggered_by: Optional[int], direction: str = "pull") -> int:
    async with AsyncSessionLocal() as session:
        log = SyncLog(status="running", triggered_by=triggered_by, direction=direction)
        session.add(log)
        await session.commit()
        await session.refresh(log)
        return log.id


async def _finalize_log(log_id: int, status: str, summary: Optional[dict] = None, error: Optional[str] = None) -> None:
    async with AsyncSessionLocal() as session:
        log = await session.get(SyncLog, log_id)
        if not log:
            return
        log.status = status
        log.finished_at = datetime.now(timezone.utc)
        if summary is not None:
            log.summary = json.dumps(summary)
        if error is not None:
            log.error_message = error[:4000]
        await session.commit()


async def run_sync(triggered_by_user_id: Optional[int]) -> dict:
    """Copy data remote -> local only. The remote connection is put into a
    READ ONLY transaction so Postgres itself rejects any accidental write,
    and every local write happens in one transaction so a failure rolls back
    cleanly instead of leaving the local DB half-synced."""
    if not settings.REMOTE_DATABASE_URL:
        raise SyncError("REMOTE_DATABASE_URL is not configured")

    log_id = await _create_log(triggered_by_user_id)
    logger.info("sync started (log_id=%s, triggered_by=%s)", log_id, triggered_by_user_id)

    summary: dict = {}
    remote_engine = create_async_engine(settings.REMOTE_DATABASE_URL, echo=False)
    try:
        async with remote_engine.connect() as remote_conn:
            async with remote_conn.begin():
                await remote_conn.execute(text("SET TRANSACTION READ ONLY"))

                async with local_engine.begin() as local_conn:
                    await _clear_local_tables(local_conn)
                    summary["users"] = await _sync_users(remote_conn, local_conn)
                    for table_name in TABLE_ORDER[1:]:
                        summary[table_name] = await _sync_table(remote_conn, local_conn, table_name)

        logger.info("sync completed (log_id=%s): %s", log_id, summary)
        await _finalize_log(log_id, "success", summary=summary)
        return {"status": "success", "summary": summary}
    except Exception as exc:
        logger.exception("sync failed (log_id=%s)", log_id)
        await _finalize_log(log_id, "failed", summary=summary, error=str(exc))
        raise SyncError(str(exc)) from exc
    finally:
        await remote_engine.dispose()


# ---------------------------------------------------------------------------
# Push: local -> remote (upsert only)
# ---------------------------------------------------------------------------

BACKUP_DIR = Path(__file__).resolve().parents[2] / "sync_backups"
MAX_CONFLICTS_REPORTED = 20


async def _last_successful_sync_started_at() -> Optional[datetime]:
    """When local and remote were last known to match: the start of the latest
    successful pull or push. Remote rows changed after this point are conflicts."""
    async with AsyncSessionLocal() as session:
        result = await session.execute(
            select(SyncLog.started_at)
            .where(SyncLog.status == "success")
            .order_by(SyncLog.started_at.desc())
            .limit(1)
        )
        return result.scalar_one_or_none()


async def _column_names(conn, table_name: str) -> set[str]:
    res = await conn.execute(
        text("SELECT column_name FROM information_schema.columns WHERE table_name = :t AND table_schema = 'public'"),
        {"t": table_name},
    )
    return {r[0] for r in res.fetchall()}


async def _read_all_rows(conn, table_name: str) -> dict[int, dict]:
    table = Base.metadata.tables[table_name]
    result = await conn.execute(select(table))
    return {row["id"]: dict(row) for row in result.mappings().all()}


def _write_backup(remote_rows: dict[str, dict[int, dict]]) -> Path:
    BACKUP_DIR.mkdir(exist_ok=True)
    path = BACKUP_DIR / f"remote-before-push-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}.json"
    payload = {t: list(rows.values()) for t, rows in remote_rows.items()}
    path.write_text(json.dumps(payload, default=str, indent=1))
    return path


def _plan_table(table_name: str, local: dict[int, dict], remote: dict[int, dict], last_sync: datetime):
    """Split local rows into inserts (id not on remote) and updates (id on remote,
    values differ). A differing row whose remote copy was created/edited after the
    last pull/push is a conflict: someone changed production since we copied it, and
    pushing would silently overwrite their change (or clobber an unrelated row
    that happens to share a newly allocated id)."""
    inserts, updates, conflicts = [], [], []
    for row_id, row in local.items():
        remote_row = remote.get(row_id)
        if remote_row is None:
            inserts.append(row)
        elif remote_row != row:
            changed_at = remote_row.get("updated_at") or remote_row.get("created_at")
            if changed_at is not None and changed_at >= last_sync:
                conflicts.append(f"{table_name}#{row_id}")
            else:
                updates.append(row)
    return inserts, updates, conflicts


async def run_push(triggered_by_user_id: Optional[int]) -> dict:
    """Copy local -> remote, UPSERT ONLY: inserts rows missing on remote and updates
    rows that changed locally. Never deletes anything on remote.

    Safety rails:
      * Refuses unless a pull has succeeded before (the local DB must be based on remote).
      * Refuses if the synced tables' columns differ between local and remote.
      * Aborts without writing if any row changed on remote since the last pull/push.
      * Saves a JSON snapshot of the remote tables to backend/sync_backups/ before writing.
      * All remote writes happen in one transaction, so any error rolls everything back.
    """
    if not settings.REMOTE_DATABASE_URL:
        raise SyncError("REMOTE_DATABASE_URL is not configured")

    last_sync = await _last_successful_sync_started_at()
    if last_sync is None:
        raise SyncError("Pull data from remote at least once before pushing")

    log_id = await _create_log(triggered_by_user_id, direction="push")
    logger.info("push started (log_id=%s, triggered_by=%s)", log_id, triggered_by_user_id)

    summary: dict = {}
    remote_engine = create_async_engine(settings.REMOTE_DATABASE_URL, echo=False)
    try:
        async with local_engine.connect() as local_conn:
            async with local_conn.begin():
                await local_conn.execute(text("SET TRANSACTION READ ONLY"))
                local_rows = {t: await _read_all_rows(local_conn, t) for t in TABLE_ORDER}
                local_cols = {t: await _column_names(local_conn, t) for t in TABLE_ORDER}

        async with remote_engine.connect() as remote_conn:
            async with remote_conn.begin():
                # Don't hang on (or hold up) production if something else holds a lock.
                await remote_conn.execute(text("SET LOCAL lock_timeout = '10s'"))

                for t in TABLE_ORDER:
                    if await _column_names(remote_conn, t) != local_cols[t]:
                        raise SyncError(f"Schema mismatch on table '{t}' — run the same migrations on both databases first")

                remote_rows = {t: await _read_all_rows(remote_conn, t) for t in TABLE_ORDER}

                plans, conflicts = {}, []
                for t in TABLE_ORDER:
                    inserts, updates, table_conflicts = _plan_table(t, local_rows[t], remote_rows[t], last_sync)
                    plans[t] = (inserts, updates)
                    conflicts.extend(table_conflicts)
                if conflicts:
                    shown = ", ".join(conflicts[:MAX_CONFLICTS_REPORTED])
                    more = f" (+{len(conflicts) - MAX_CONFLICTS_REPORTED} more)" if len(conflicts) > MAX_CONFLICTS_REPORTED else ""
                    raise SyncError(
                        f"Nothing was pushed: these rows changed on remote since your last pull/push: {shown}{more}. "
                        "Pull again, redo your local changes, then push."
                    )

                backup_path = _write_backup(remote_rows)
                logger.info("push: remote snapshot saved to %s", backup_path)

                for t in TABLE_ORDER:
                    inserts, updates = plans[t]
                    table = Base.metadata.tables[t]
                    if t == "users" and inserts:
                        # New users go in with parent_id NULL first so the self-referential
                        # FK can't fail on ordering, then get their real parent_id below.
                        await remote_conn.execute(pg_insert(table).values([{**r, "parent_id": None} for r in inserts]))
                        await _upsert_rows(remote_conn, t, updates)
                        for r in inserts:
                            if r["parent_id"] is not None:
                                await remote_conn.execute(
                                    table.update().where(table.c.id == r["id"])
                                    .values(parent_id=r["parent_id"], updated_at=r["updated_at"])
                                )
                    else:
                        await _upsert_rows(remote_conn, t, inserts + updates)
                    if inserts:
                        await _reset_sequence(remote_conn, t)
                    summary[t] = f"{len(inserts)} new, {len(updates)} updated"

        logger.info("push completed (log_id=%s): %s", log_id, summary)
        await _finalize_log(log_id, "success", summary=summary)
        return {"status": "success", "summary": summary, "backup": backup_path.name}
    except Exception as exc:
        logger.exception("push failed (log_id=%s)", log_id)
        await _finalize_log(log_id, "failed", summary=summary or None, error=str(exc))
        raise SyncError(str(exc)) from exc
    finally:
        await remote_engine.dispose()
