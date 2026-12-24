// Formats the elapsed time since an ISO timestamp as HH:MM:SS for live timer displays.
export function formatElapsed(startedAt: string, nowMs: number): string {
  const started = new Date(startedAt).getTime();
  if (!Number.isFinite(started)) return '00:00:00';
  const seconds = Math.max(0, Math.floor((nowMs - started) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  return [hours, minutes, secs].map(part => String(part).padStart(2, '0')).join(':');
}
