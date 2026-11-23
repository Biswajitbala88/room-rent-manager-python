"""add_direction_to_sync_logs

Revision ID: d4e5f6a7b8c9
Revises: 7d6a6c608350
Create Date: 2026-11-23 14:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'd4e5f6a7b8c9'
down_revision: Union[str, Sequence[str], None] = '7d6a6c608350'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Every sync logged before this column existed was a pull (remote -> local).
    op.add_column(
        'sync_logs',
        sa.Column('direction', sa.String(length=10), nullable=False, server_default='pull'),
    )


def downgrade() -> None:
    op.drop_column('sync_logs', 'direction')
