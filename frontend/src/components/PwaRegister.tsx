'use client';
import { useEffect } from 'react';

export default function PwaRegister() {
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    if (process.env.NODE_ENV !== 'production') {
      // In dev, Next serves JS chunks at stable URLs, so the service worker's
      // cache-first asset strategy keeps running stale code after every edit.
      // Remove any worker and cache left over from an earlier visit instead.
      navigator.serviceWorker.getRegistrations().then((regs) => regs.forEach((r) => r.unregister()));
      if ('caches' in window) {
        caches.keys().then((keys) => keys.forEach((key) => caches.delete(key)));
      }
      return;
    }

    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Non-fatal: the app works fine without the service worker, it just loses
      // the install prompt / offline fallback.
    });
  }, []);

  return null;
}
