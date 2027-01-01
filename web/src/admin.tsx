import { useEffect, useState } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type AdminStatus = {
  status: string; database: string; migration_count: number; backup_total: number;
  last_successful_backup_at: string | null; last_backup_status: string | null; pending_offsite: number;
  unacknowledged_alerts: number; server_time: string;
};
type BackupRun = {
  id: string; trigger: string; status: string; file_name: string | null; size_bytes: number | null; sha256: string | null;
  media_file_name: string | null; media_size_bytes: number | null; media_sha256: string | null;
  verified_status: 'unverified' | 'verified' | 'failed'; verified_at: string | null; verification_error: string | null;
  started_at: string; finished_at: string | null; error: string | null; offsite_status: string;
  offsite_attempts: number; offsite_error: string | null; offsite_synced_at: string | null; next_offsite_attempt_at: string | null;
};
type BackupSettings = {
  organization_id: string; enabled: boolean; interval_hours: number; keep_daily: number; keep_weekly: number;
  keep_monthly: number; offsite_enabled: boolean; offsite_configured: boolean; media_directory_configured: boolean; updated_at: string;
};
type BackupTarget = {
  id: string; name: string; remote_target: string; is_active: boolean; created_at: string; updated_at: string; disabled_at: string | null;
};
type TargetSync = {
  id: string; backup_run_id: string; target_name: string; kind: 'dump' | 'media'; file_name: string; status: string;
  attempts: number; error: string | null; created_at: string; synced_at: string | null;
};
type AlertDelivery = {
  channel: 'email' | 'webhook'; status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number; last_error: string | null; sent_at: string | null; next_attempt_at: string | null;
};
type AdminAlert = {
  id: string; kind: string; message: string; backup_run_id: string | null; created_at: string; acknowledged_at: string | null;
  deliveries: AlertDelivery[];
};
type RestoreResult = { restored: boolean; file_name: string; safety_backup_id: string; safety_backup_file_name: string | null };
type TestRestoreResult = { tested: boolean; file_name: string; scratch_database: string; table_count: number; user_count: number; cleaned_up: boolean };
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
  const [targets, setTargets] = useState<BackupTarget[]>([]);
  const [targetSyncs, setTargetSyncs] = useState<TargetSync[]>([]);
  const [alerts, setAlerts] = useState<AdminAlert[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [targetName, setTargetName] = useState('');
  const [targetRemote, setTargetRemote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true); onBusyChange(true); setError(null);
    try { await action(); } catch (caught) { setError(msg(caught)); } finally { setBusy(false); onBusyChange(false); }
  }

  async function load() {
    const [nextStatus, nextRuns, nextSettings, nextTargets, nextSyncs, nextAlerts] = await Promise.all([
      request<AdminStatus>('/api/v1/admin/status'),
      request<BackupRun[]>('/api/v1/admin/backups?limit=50'),
      request<BackupSettings>('/api/v1/admin/backups/settings'),
      request<BackupTarget[]>('/api/v1/admin/backup-targets'),
      request<TargetSync[]>('/api/v1/admin/backup-target-syncs?limit=50'),
      request<AdminAlert[]>('/api/v1/admin/alerts?limit=50'),
    ]);
    setStatus(nextStatus); setRuns(nextRuns); setSettings(nextSettings); setDraft(toDraft(nextSettings));
    setTargets(nextTargets); setTargetSyncs(nextSyncs); setAlerts(nextAlerts);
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

  async function verifyBackup(item: BackupRun) {
    setNotice(null);
    await run(async () => {
      const verified = await request<BackupRun>(`/api/v1/admin/backups/${encodeURIComponent(item.id)}/verify`, json('POST'));
      setNotice(verified.verified_status === 'verified' ? 'Backup verified.' : `Verification failed: ${verified.verification_error ?? 'unknown error'}`);
      await load();
    });
  }

  async function testRestoreBackup(item: BackupRun) {
    setNotice(null);
    await run(async () => {
      const result = await request<TestRestoreResult>(`/api/v1/admin/backups/${encodeURIComponent(item.id)}/test-restore`, json('POST'));
      setNotice(`Test restore passed for ${result.file_name}: ${result.table_count} tables and ${result.user_count} users in a temporary copy. The temporary database was removed.`);
    });
  }

  async function restoreBackup(item: BackupRun) {
    if (!item.file_name) return;
    const typed = window.prompt(`This replaces the live database with ${item.file_name}. A safety backup is made first. Type RESTORE to continue.`);
    if (typed === null) return;
    if (typed.trim() !== 'RESTORE' || !window.confirm(`Restore ${item.file_name} into the live database now?`)) {
      setError('Restore cancelled. Type RESTORE exactly to confirm.');
      return;
    }
    setNotice(null);
    await run(async () => {
      const result = await request<RestoreResult>(`/api/v1/admin/backups/${encodeURIComponent(item.id)}/restore`, json('POST', { confirmation: 'RESTORE', confirm_file_name: item.file_name }));
      setNotice(`Restored ${result.file_name}. Safety backup: ${result.safety_backup_file_name ?? result.safety_backup_id}.`);
      await load();
    });
  }

  async function addTarget(event: React.FormEvent) {
    event.preventDefault(); setNotice(null);
    await run(async () => {
      await request<BackupTarget>('/api/v1/admin/backup-targets', json('POST', { name: targetName, remote_target: targetRemote }));
      setTargetName(''); setTargetRemote(''); setNotice('Backup target added.');
      await load();
    });
  }

  async function disableTarget(item: BackupTarget) {
    if (!window.confirm(`Disable backup target ${item.name}?`)) return;
    setNotice(null);
    await run(async () => {
      await request<BackupTarget>(`/api/v1/admin/backup-targets/${encodeURIComponent(item.id)}`, json('DELETE'));
      setNotice('Backup target disabled.');
      await load();
    });
  }

  async function acknowledge(item: AdminAlert) {
    setNotice(null);
    await run(async () => {
      await request<AdminAlert>(`/api/v1/admin/alerts/${encodeURIComponent(item.id)}/acknowledge`, json('POST'));
      setNotice('Alert acknowledged.');
      await load();
    });
  }

  return (
    <main className="page" aria-labelledby="admin-heading">
      <div className="page-heading">
        <h1 id="admin-heading">Admin console</h1>
        <p>Backup status, backup settings, and system health for this server.</p>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="toolbar">
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(load)}>Refresh</button>
        {canManage && <button type="button" disabled={busy} onClick={() => void runBackup()}>Run backup now</button>}
      </div>

      {alerts.some(item => item.acknowledged_at === null) && <section className="panel" aria-labelledby="alerts-heading">
        <h2 id="alerts-heading">Alerts</h2>
        <p>Unacknowledged backup, restore, and commerce sync problems. Set <code>ALERT_EMAIL_TO</code> or <code>ALERT_WEBHOOK_URL</code> to also send alerts by email or webhook, then acknowledge the alert.</p>
        <div className="table-wrap"><table className="alerts-table">
          <thead><tr><th>Created</th><th>Kind</th><th>Message</th><th>Delivery</th>{canManage && <th>Actions</th>}</tr></thead>
          <tbody>{alerts.filter(item => item.acknowledged_at === null).map(item => <tr key={item.id}>
            <td data-label="Created">{new Date(item.created_at).toLocaleString()}</td>
            <td data-label="Kind">{item.kind}</td>
            <td data-label="Message">{item.message}</td>
            <td data-label="Delivery">{item.deliveries.length === 0 ? 'No channels configured' : <ul className="alert-deliveries">
              {item.deliveries.map(delivery => <li key={delivery.channel}>
                <span><span className={`alert-delivery-status is-${delivery.status}`}>{delivery.channel}: {delivery.status}</span>{delivery.attempts > 0 ? ` (${delivery.attempts} ${delivery.attempts === 1 ? 'attempt' : 'attempts'})` : ''}</span>
                {delivery.last_error && <span className="alert-delivery-error">{delivery.last_error}</span>}
              </li>)}
            </ul>}</td>
            {canManage && <td data-label="Actions"><button type="button" className="secondary" disabled={busy} onClick={() => void acknowledge(item)}>Acknowledge</button></td>}
          </tr>)}</tbody>
        </table></div>
      </section>}

      <section className="panel" aria-labelledby="system-status-heading">
        <h2 id="system-status-heading">System status</h2>
        {status ? <dl>
          <dt>Database</dt><dd>{status.database}</dd>
          <dt>Schema migrations</dt><dd>{status.migration_count}</dd>
          <dt>Backups stored</dt><dd>{status.backup_total}</dd>
          <dt>Last successful backup</dt><dd>{status.last_successful_backup_at ? new Date(status.last_successful_backup_at).toLocaleString() : 'None yet'}</dd>
          <dt>Last backup status</dt><dd>{status.last_backup_status ?? 'None yet'}</dd>
          <dt>Pending offsite uploads</dt><dd>{status.pending_offsite}</dd>
          <dt>Unacknowledged alerts</dt><dd>{status.unacknowledged_alerts}</dd>
          <dt>Server time</dt><dd>{new Date(status.server_time).toLocaleString()}</dd>
        </dl> : <p>Loading status…</p>}
      </section>

      {settings && draft && <section className="panel" aria-labelledby="backup-settings-heading">
        <h2 id="backup-settings-heading">Backup settings</h2>
        <p>Offsite upload is {settings.offsite_configured ? 'configured' : 'not configured'}. Set the default offsite target and encryption key with server environment variables. Extra offsite targets can be added below.</p>
        <p>Uploaded media and receipts are stored in the database, so every backup includes them. {settings.media_directory_configured ? 'An external media folder is also archived with each backup.' : 'An optional MEDIA_DIR folder is archived as a separate encrypted file when configured.'}</p>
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

      <section className="panel" aria-labelledby="backup-targets-heading">
        <h2 id="backup-targets-heading">Extra offsite targets</h2>
        <p>Each active target gets its own encrypted upload copy. Use an rclone target such as <code>remote:shopbear-backups</code>.</p>
        {targets.length === 0 ? <p>No extra offsite targets are saved.</p> : <div className="table-wrap"><table>
          <thead><tr><th>Name</th><th>Target</th><th>Status</th>{canManage && <th>Actions</th>}</tr></thead>
          <tbody>{targets.map(item => <tr key={item.id}>
            <td>{item.name}</td>
            <td>{item.remote_target}</td>
            <td>{item.is_active ? 'Active' : `Disabled${item.disabled_at ? ` on ${new Date(item.disabled_at).toLocaleString()}` : ''}`}</td>
            {canManage && <td>{item.is_active && <button type="button" className="secondary" disabled={busy} onClick={() => void disableTarget(item)}>Disable</button>}</td>}
          </tr>)}</tbody>
        </table></div>}
        {canManage && <form className="location-form" onSubmit={event => void addTarget(event)} aria-label="Add backup target">
          <h3>Add a target</h3>
          <label className="field">Name<input required maxLength={100} value={targetName} onChange={event => setTargetName(event.target.value)} /></label>
          <label className="field">Rclone target<input required maxLength={500} placeholder="remote:shopbear-backups" value={targetRemote} onChange={event => setTargetRemote(event.target.value)} /></label>
          <div className="form-actions"><button type="submit" disabled={busy}>Add target</button></div>
        </form>}
        {targetSyncs.length > 0 && <>
          <h3>Recent target syncs</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>Created</th><th>Target</th><th>Kind</th><th>File</th><th>Status</th><th>Error</th></tr></thead>
            <tbody>{targetSyncs.map(item => <tr key={item.id}>
              <td>{new Date(item.created_at).toLocaleString()}</td>
              <td>{item.target_name}</td>
              <td>{item.kind}</td>
              <td>{item.file_name}</td>
              <td>{item.status}{item.attempts > 0 ? ` (${item.attempts} tries)` : ''}</td>
              <td>{item.error ?? '-'}</td>
            </tr>)}</tbody>
          </table></div>
        </>}
      </section>

      <section className="panel" aria-labelledby="backup-history-heading">
        <h2 id="backup-history-heading">Backup history</h2>
        {!runs.length && <p>No backups yet.</p>}
        {!!runs.length && <div className="table-wrap"><table>
          <thead><tr><th>Started</th><th>Trigger</th><th>Status</th><th>File</th><th>Size</th><th>Media archive</th><th>Verified</th><th>Offsite</th><th>Error</th>{canManage && <th>Actions</th>}</tr></thead>
          <tbody>{runs.map(item => <tr key={item.id}>
            <td>{new Date(item.started_at).toLocaleString()}</td>
            <td>{item.trigger}</td>
            <td>{item.status}</td>
            <td>{item.file_name ?? '-'}</td>
            <td>{formatBytes(item.size_bytes)}</td>
            <td>{item.media_file_name ? `${item.media_file_name} (${formatBytes(item.media_size_bytes)})` : '-'}</td>
            <td>{item.verified_status === 'verified' ? 'Verified' : item.verified_status === 'failed' ? `Failed: ${item.verification_error ?? 'see error'}` : 'Not checked'}</td>
            <td>{item.offsite_status}{item.offsite_attempts > 0 ? ` (${item.offsite_attempts} tries)` : ''}</td>
            <td>{item.error ?? item.offsite_error ?? '-'}</td>
            {canManage && <td>
              <div className="row-actions">
                {item.status === 'succeeded' && <button type="button" className="secondary" disabled={busy} onClick={() => void verifyBackup(item)}>Verify</button>}
                {item.status === 'succeeded' && <button type="button" className="secondary" disabled={busy}
                  aria-label={`Test restore ${item.file_name ?? 'backup'}`} onClick={() => void testRestoreBackup(item)}>Test restore</button>}
                {item.status === 'succeeded' && (item.offsite_status === 'pending' || item.offsite_status === 'failed')
                  && <button type="button" className="secondary" disabled={busy} aria-label={`Retry offsite sync for ${item.file_name ?? 'backup'}`} onClick={() => void retrySync(item)}>Retry sync</button>}
                {item.status === 'succeeded' && item.file_name && <button type="button" className="secondary" disabled={busy} onClick={() => void restoreBackup(item)}>Restore</button>}
              </div>
            </td>}
          </tr>)}</tbody>
        </table></div>}
      </section>
    </main>
  );
}
