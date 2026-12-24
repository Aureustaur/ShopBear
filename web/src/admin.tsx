import { useEffect, useState } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type AdminStatus = {
  status: string; database: string; migration_count: number; backup_total: number;
  last_successful_backup_at: string | null; last_backup_status: string | null; pending_offsite: number; server_time: string;
};
type BackupRun = {
  id: string; trigger: string; status: string; file_name: string | null; size_bytes: number | null; sha256: string | null;
  started_at: string; finished_at: string | null; error: string | null; offsite_status: string;
  offsite_attempts: number; offsite_error: string | null; offsite_synced_at: string | null; next_offsite_attempt_at: string | null;
};
type BackupSettings = {
  organization_id: string; enabled: boolean; interval_hours: number; keep_daily: number; keep_weekly: number;
  keep_monthly: number; offsite_enabled: boolean; offsite_configured: boolean; updated_at: string;
};
type Draft = { enabled: boolean; interval_hours: string; keep_daily: string; keep_weekly: string; keep_monthly: string; offsite_enabled: boolean };

const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const formatBytes = (value: number | null) => {
  if (value === null) return '-';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
};
const toDraft = (settings: BackupSettings): Draft => ({
  enabled: settings.enabled, interval_hours: String(settings.interval_hours), keep_daily: String(settings.keep_daily),
  keep_weekly: String(settings.keep_weekly), keep_monthly: String(settings.keep_monthly), offsite_enabled: settings.offsite_enabled,
});

export function Admin({ canManage, request, onBusyChange }: {
  canManage: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [runs, setRuns] = useState<BackupRun[]>([]);
  const [settings, setSettings] = useState<BackupSettings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true); onBusyChange(true); setError(null);
    try { await action(); } catch (caught) { setError(msg(caught)); } finally { setBusy(false); onBusyChange(false); }
  }

  async function load() {
    const [nextStatus, nextRuns, nextSettings] = await Promise.all([
      request<AdminStatus>('/api/v1/admin/status'),
      request<BackupRun[]>('/api/v1/admin/backups?limit=50'),
      request<BackupSettings>('/api/v1/admin/backups/settings'),
    ]);
    setStatus(nextStatus); setRuns(nextRuns); setSettings(nextSettings); setDraft(toDraft(nextSettings));
  }

  useEffect(() => { void run(load); }, []);

  async function saveSettings(event: React.FormEvent) {
    event.preventDefault(); if (!draft) return;
    setNotice(null);
    await run(async () => {
      const saved = await request<BackupSettings>('/api/v1/admin/backups/settings', json('PUT', {
        enabled: draft.enabled, interval_hours: Number(draft.interval_hours), keep_daily: Number(draft.keep_daily),
        keep_weekly: Number(draft.keep_weekly), keep_monthly: Number(draft.keep_monthly), offsite_enabled: draft.offsite_enabled,
      }));
      setSettings(saved); setDraft(toDraft(saved)); setNotice('Backup settings saved.');
    });
  }

  async function runBackup() {
    setNotice(null);
    await run(async () => {
      await request<BackupRun>('/api/v1/admin/backups', json('POST'));
      setNotice('Backup finished.');
      await load();
    });
  }

  async function retrySync(item: BackupRun) {
    setNotice(null);
    await run(async () => {
      await request<BackupRun>(`/api/v1/admin/backups/${encodeURIComponent(item.id)}/sync`, json('POST'));
      setNotice('Offsite sync finished.');
      await load();
    });
  }

  return (
    <section aria-labelledby="admin-heading">
      <h1 id="admin-heading">Admin console</h1>
      <p>Backup status, backup settings, and system health for this server.</p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="toolbar">
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(load)}>Refresh</button>
        {canManage && <button type="button" disabled={busy} onClick={() => void runBackup()}>Run backup now</button>}
      </div>

      <section className="panel" aria-labelledby="system-status-heading">
        <h2 id="system-status-heading">System status</h2>
        {status ? <dl>
          <dt>Database</dt><dd>{status.database}</dd>
          <dt>Schema migrations</dt><dd>{status.migration_count}</dd>
          <dt>Backups stored</dt><dd>{status.backup_total}</dd>
          <dt>Last successful backup</dt><dd>{status.last_successful_backup_at ? new Date(status.last_successful_backup_at).toLocaleString() : 'None yet'}</dd>
          <dt>Last backup status</dt><dd>{status.last_backup_status ?? 'None yet'}</dd>
          <dt>Pending offsite uploads</dt><dd>{status.pending_offsite}</dd>
          <dt>Server time</dt><dd>{new Date(status.server_time).toLocaleString()}</dd>
        </dl> : <p>Loading status…</p>}
      </section>

      {settings && draft && <section className="panel" aria-labelledby="backup-settings-heading">
        <h2 id="backup-settings-heading">Backup settings</h2>
        <p>Offsite upload is {settings.offsite_configured ? 'configured' : 'not configured'}. Set the offsite target and encryption key with server environment variables.</p>
        <form className="location-form" onSubmit={event => void saveSettings(event)} aria-label="Backup settings">
          <fieldset disabled={busy || !canManage} style={{ display: 'contents' }}>
            <label className="field">Automatic backups<input type="checkbox" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} /></label>
            <label className="field">Interval in hours<input type="number" required min={1} max={168} value={draft.interval_hours} onChange={event => setDraft({ ...draft, interval_hours: event.target.value })} /></label>
            <label className="field">Keep daily backups<input type="number" required min={1} max={90} value={draft.keep_daily} onChange={event => setDraft({ ...draft, keep_daily: event.target.value })} /></label>
            <label className="field">Keep weekly backups<input type="number" required min={1} max={52} value={draft.keep_weekly} onChange={event => setDraft({ ...draft, keep_weekly: event.target.value })} /></label>
            <label className="field">Keep monthly backups<input type="number" required min={1} max={24} value={draft.keep_monthly} onChange={event => setDraft({ ...draft, keep_monthly: event.target.value })} /></label>
            <label className="field">Offsite upload<input type="checkbox" checked={draft.offsite_enabled} onChange={event => setDraft({ ...draft, offsite_enabled: event.target.checked })} /></label>
          </fieldset>
          {canManage && <div className="row-actions"><button type="submit" disabled={busy}>Save settings</button></div>}
        </form>
      </section>}

      <section className="panel" aria-labelledby="backup-history-heading">
        <h2 id="backup-history-heading">Backup history</h2>
        {!runs.length && <p>No backups yet.</p>}
        {!!runs.length && <div className="table-wrap"><table>
          <thead><tr><th>Started</th><th>Trigger</th><th>Status</th><th>File</th><th>Size</th><th>Offsite</th><th>Error</th>{canManage && <th>Actions</th>}</tr></thead>
          <tbody>{runs.map(item => <tr key={item.id}>
            <td>{new Date(item.started_at).toLocaleString()}</td>
            <td>{item.trigger}</td>
            <td>{item.status}</td>
            <td>{item.file_name ?? '-'}</td>
            <td>{formatBytes(item.size_bytes)}</td>
            <td>{item.offsite_status}{item.offsite_attempts > 0 ? ` (${item.offsite_attempts} tries)` : ''}</td>
            <td>{item.error ?? item.offsite_error ?? '-'}</td>
            {canManage && <td>{item.status === 'succeeded' && (item.offsite_status === 'pending' || item.offsite_status === 'failed')
              && <button type="button" className="secondary" disabled={busy} aria-label={`Retry offsite sync for ${item.file_name ?? 'backup'}`} onClick={() => void retrySync(item)}>Retry sync</button>}</td>}
          </tr>)}</tbody>
        </table></div>}
      </section>
    </section>
  );
}
