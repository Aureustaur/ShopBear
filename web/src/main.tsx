import { StrictMode, useCallback, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { Customers } from './customers.js';
import { Inventory } from './inventory.js';
import { WorkOrders } from './work-orders.js';
import { Procurement } from './procurement.js';
import { Pos } from './pos.js';
import { Timeclock } from './timeclock.js';
import { Reports } from './reports.js';
import { Invoices } from './invoices.js';
import { Fulfillment } from './fulfillment.js';
import { Admin } from './admin.js';
import {
  THEME_PRESETS,
  isThemePreference,
  loadThemePreference,
  resolveTheme,
  saveThemePreference,
  type BrandColors,
  type ThemePreference,
  type ThemePresetId,
} from './themes.js';

const colorFields = [
  ['primary', 'Primary'], ['primary_foreground', 'Primary text'], ['accent', 'Accent'],
  ['background', 'Background'], ['surface', 'Surface'], ['text', 'Text'], ['muted', 'Muted text'],
  ['success', 'Success'], ['warning', 'Warning'], ['danger', 'Danger'],
] as const;
const textFields = [
  ['brand_name', 'Brand name'], ['receipt_header', 'Receipt header'], ['receipt_footer', 'Receipt footer'],
  ['invoice_header', 'Invoice header'], ['invoice_footer', 'Invoice footer'], ['email_footer', 'Email footer'],
  ['support_email', 'Support email'], ['support_phone', 'Support phone'], ['website', 'Website'], ['tax_id', 'Tax ID'],
] as const;
type Field = (typeof colorFields)[number][0] | (typeof textFields)[number][0];
type Branding = Record<Field, string | null> & { logo_url: string | null; favicon_asset_id: string | null; warnings: string[] };
type BrandingDraft = Partial<Record<Field, string | null>> & { logo_asset_id?: string | null };
type Location = { id: string; name: string; code: string; timezone: string; is_active: boolean };
type Session = { user: { id: string; display_name: string; email: string | null }; active_location_id: string | null; permissions: string[]; roles: string[]; auth_method: string };
type PublicBranding = Pick<Branding, (typeof colorFields)[number][0] | 'brand_name' | 'logo_url' | 'favicon_asset_id'>;
type User = { id: string; display_name: string; email: string | null; is_active: boolean };
const roleNames = ['SuperAdmin', 'Manager', 'Tech', 'Counter'] as const;

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
type LocationDraft = { name: string; code: string; timezone: string };
const emptyLocation: LocationDraft = { name: '', code: '', timezone: 'UTC' };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    try {
      const data: unknown = await response.json();
      if (typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string') message = data.error;
    } catch { /* Keep the status message if the server did not return JSON. */ }
    throw new RequestError(message, response.status);
  }
  const body = await response.text();
  return body ? JSON.parse(body) as T : undefined as T;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed.';
}

function Settings({ session, onBrandingSaved }: { session: Session; onBrandingSaved: (locationId: string | null, branding: Branding) => void }) {
  const [locations, setLocations] = useState<Location[]>([]);
  const [locationId, setLocationId] = useState(session.active_location_id ?? '');
  const [branding, setBranding] = useState<Branding | null>(null);
  const [draft, setDraft] = useState<BrandingDraft>({});
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [locationDraft, setLocationDraft] = useState<LocationDraft>(emptyLocation);

  const loadLocations = useCallback(async () => {
    setLocations(await request<Location[]>('/api/v1/locations'));
  }, []);
  const loadBranding = useCallback(async (id: string, updateDraft: boolean, signal?: AbortSignal) => {
    const query = id ? `?location_id=${encodeURIComponent(id)}` : '';
    const data = await request<Branding>(`/api/v1/settings/branding${query}`, { signal });
    setBranding(data);
    if (updateDraft) {
      setDraft({});
      setDirty(false);
    }
    return data;
  }, []);

  useEffect(() => { setLocationId(session.active_location_id ?? ''); }, [session.active_location_id]);

  useEffect(() => {
    let active = true;
    loadLocations().catch((reason: unknown) => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [loadLocations]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    if (!session.permissions.includes('settings.branding.write')) { setLoading(false); return () => controller.abort(); }
    loadBranding(locationId, true, controller.signal)
      .catch((reason: unknown) => { if (!controller.signal.aborted) { setBranding(null); setError(message(reason)); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [locationId, loadBranding, session.permissions]);

  useEffect(() => {
    if (!session.permissions.includes('settings.branding.write')) return;
    const events = new EventSource('/api/v1/branding/events');
    const onUpdate = () => { void loadBranding(locationId, false).catch(() => { /* The normal request reports errors. */ }); };
    events.addEventListener('branding.updated', onUpdate);
    return () => events.close();
  }, [locationId, loadBranding, session.permissions]);

  function applyPreset(presetId: ThemePresetId) {
    const preset = THEME_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    setDraft((previous) => ({ ...previous, ...preset.colors }));
    setDirty(true);
    setNotice(`${preset.label} colors loaded. Save branding to apply.`);
  }

  function changeLocation(id: string) {
    if (dirty && !window.confirm('Discard unsaved branding changes?')) return;
    setLocationId(id);
    setNotice('');
  }

  async function saveBranding(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true); setError(''); setNotice('');
    try {
      const targetLocationId = locationId || null;
      const data = await request<Branding>('/api/v1/settings/branding', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ location_id: targetLocationId, ...draft }),
      });
      setBranding(data);
      setDraft({});
      setDirty(false);
      onBrandingSaved(targetLocationId, data);
      setNotice('Branding saved.');
    } catch (reason) { setError(message(reason)); }
    finally { setSaving(false); }
  }

  async function uploadLogo(file: File) {
    setSaving(true); setError(''); setNotice('');
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('The image must be 2 MiB or smaller.');
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read the image.'));
        reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not read the image.'));
        reader.readAsDataURL(file);
      });
      const asset = await request<{ id: string }>('/api/v1/media', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, mime_type: file.type, data_base64: dataUrl.split(',')[1], location_id: locationId || null }),
      });
      setDraft((previous) => ({ ...previous, logo_asset_id: asset.id }));
      setDirty(true);
      setNotice('Logo uploaded. Save branding to use it.');
    } catch (reason) { setError(message(reason)); }
    finally { setSaving(false); }
  }

  async function saveLocation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true); setError(''); setNotice('');
    try {
      await request<Location>(editingId ? `/api/v1/locations/${encodeURIComponent(editingId)}` : '/api/v1/locations', {
        method: editingId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(locationDraft),
      });
      await loadLocations();
      setEditingId(''); setLocationDraft(emptyLocation); setNotice('Location saved.');
    } catch (reason) { setError(message(reason)); }
    finally { setSaving(false); }
  }

  async function archiveLocation(location: Location) {
    if (!window.confirm(`Archive ${location.name}?`)) return;
    setSaving(true); setError(''); setNotice('');
    try {
      await request<unknown>(`/api/v1/locations/${encodeURIComponent(location.id)}`, { method: 'DELETE' });
      await loadLocations();
      if (locationId === location.id) setLocationId('');
      setNotice('Location archived.');
    } catch (reason) { setError(message(reason)); }
    finally { setSaving(false); }
  }

  function editField(key: Field, value: string | null) {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setDirty(true);
  }

  return (
    <div>
      <main className="page">
        <div className="page-heading"><p className="eyebrow">Organization</p><h1>Settings</h1><p>Manage locations and the look of your shop.</p>
          <label className="compact-field branding-scope">Branding scope<select value={locationId} onChange={(event) => changeLocation(event.target.value)}>{session.roles.includes('SuperAdmin') && <option value="">Organization default</option>}{locations.filter((location) => location.is_active).map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}</select></label>
        </div>
        {error && <div className="alert error" role="alert">{error} Check the server connection and try again. <button type="button" className="text-button" onClick={() => window.location.reload()}>Retry</button></div>}
        {notice && <div className="alert" role="status">{notice}</div>}
        <div className="layout">
          {session.permissions.includes('settings.branding.write') && <section className="panel" aria-labelledby="branding-heading">
            <div className="section-heading"><div><p className="eyebrow">Appearance</p><h2 id="branding-heading">Branding</h2></div><span className="scope">{locationId ? 'Location' : 'Organization'}</span></div>
            <p>Changes apply to {locationId ? 'this location' : 'the organization default'}. The form shows current values. Only changed fields are saved.</p>
            {loading && <p role="status">Loading branding…</p>}
            {!loading && !branding && <p>Branding is unavailable. Check the server connection.</p>}
            {branding && !loading && <form onSubmit={(event) => void saveBranding(event)}>
              {branding.warnings?.length > 0 && <div className="alert warning" role="status"><strong>Check these colors:</strong><ul>{branding.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul></div>}
              <h3>Identity and documents</h3>
              <label className="field">Logo (PNG, JPEG, or WebP; maximum 2 MiB)
                <input type="file" accept="image/png,image/jpeg,image/webp" disabled={saving} onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadLogo(file); event.target.value = ''; }} />
              </label>
              {locationId && <button type="button" className="text-button" onClick={() => { setDraft((previous) => ({ ...previous, logo_asset_id: null })); setDirty(true); }}>Inherit organization logo on save</button>}
              <div className="field-grid">{textFields.map(([key, label]) => <div className="field" key={key}>
                <label htmlFor={`brand-${key}`}>{label}</label>
                <input id={`brand-${key}`} value={draft[key] === null ? '' : (draft[key] ?? branding[key] ?? '')} disabled={draft[key] === null} onChange={(event) => editField(key, event.target.value)} />
                {locationId && <label className="inherit"><input type="checkbox" checked={draft[key] === null} onChange={(event) => editField(key, event.target.checked ? null : (branding[key] ?? ''))} /> Inherit on save</label>}
              </div>)}</div>
              <h3>Theme presets</h3>
              <p>Apply a Bear Built color palette to this draft, then customize individual hex values below.</p>
              <div className="theme-preset-grid" role="group" aria-label="Theme presets">
                {THEME_PRESETS.map((preset) => {
                  const matchesPreset = colorFields.every(([key]) => {
                    const value = draft[key] === undefined ? branding[key] : draft[key];
                    return typeof value === 'string' && value.toLowerCase() === preset.colors[key].toLowerCase();
                  });
                  return (
                    <button
                      type="button"
                      key={preset.id}
                      className={matchesPreset ? 'theme-preset-card is-active' : 'theme-preset-card'}
                      aria-pressed={matchesPreset}
                      disabled={saving}
                      onClick={() => applyPreset(preset.id)}
                    >
                      <span className="theme-preset-swatches" aria-hidden="true">
                        <span className="theme-swatch-dot" style={{ background: preset.colors.background }} />
                        <span className="theme-swatch-dot" style={{ background: preset.colors.surface }} />
                        <span className="theme-swatch-dot" style={{ background: preset.colors.primary }} />
                        <span className="theme-swatch-dot" style={{ background: preset.colors.accent }} />
                      </span>
                      <span className="theme-preset-title">{preset.label}</span>
                      <span className="theme-preset-desc">{preset.description}</span>
                    </button>
                  );
                })}
              </div>
              <h3>Colors</h3><p>Use six-digit hex colors, such as #f59e0b.</p>
              <div className="field-grid colors">{colorFields.map(([key, label]) => {
                const rawValue = draft[key] === null ? '' : (draft[key] ?? branding[key] ?? '');
                const pickerValue = /^#[0-9a-fA-F]{6}$/.test(rawValue) ? rawValue : '#000000';
                return (
                  <div className="field" key={key}>
                    <label htmlFor={`brand-${key}`}>{label}</label>
                    <div className="color-input-row">
                      <input
                        type="color"
                        className="color-swatch-input"
                        aria-label={`${label} color picker`}
                        value={pickerValue}
                        disabled={draft[key] === null || saving}
                        onChange={(event) => editField(key, event.target.value)}
                      />
                      <input
                        id={`brand-${key}`}
                        value={rawValue}
                        disabled={draft[key] === null}
                        pattern="#[0-9a-fA-F]{6}"
                        required={draft[key] !== null}
                        onChange={(event) => editField(key, event.target.value)}
                      />
                    </div>
                    {locationId && <label className="inherit"><input type="checkbox" checked={draft[key] === null} onChange={(event) => editField(key, event.target.checked ? null : (branding[key] ?? ''))} /> Inherit on save</label>}
                  </div>
                );
              })}</div>
              <div className="form-actions"><button type="submit" disabled={saving || !dirty}>Save branding</button></div>
            </form>}
          </section>}
          {session.permissions.includes('locations.write') && <section className="panel" aria-labelledby="locations-heading">
            <div className="section-heading"><div><p className="eyebrow">Your shop</p><h2 id="locations-heading">Locations</h2></div></div>
            <p>Add a location or change its details.</p>
            <ul className="location-list">{locations.map((location) => <li key={location.id}>
              <div><strong>{location.name}</strong><p>{location.code} · {location.timezone}{!location.is_active && ' · Inactive'}</p></div>
              {location.is_active && <div className="row-actions"><button type="button" className="text-button" onClick={() => { setEditingId(location.id); setLocationDraft({ name: location.name, code: location.code, timezone: location.timezone }); }}>Edit</button><button type="button" className="text-button" disabled={saving} onClick={() => void archiveLocation(location)}>Archive</button></div>}
            </li>)}</ul>
            {locations.length === 0 && <p>No locations found.</p>}
            {(session.roles.includes('SuperAdmin') || editingId) && <form className="location-form" onSubmit={(event) => void saveLocation(event)}>
              <h3>{editingId ? 'Edit location' : 'Add a location'}</h3>
              <label className="field">Name<input required maxLength={200} value={locationDraft.name} onChange={(event) => setLocationDraft({ ...locationDraft, name: event.target.value })} /></label>
              <label className="field">Code<input required maxLength={40} value={locationDraft.code} onChange={(event) => setLocationDraft({ ...locationDraft, code: event.target.value })} /></label>
              <label className="field">Time zone<input required value={locationDraft.timezone} onChange={(event) => setLocationDraft({ ...locationDraft, timezone: event.target.value })} /><span className="hint">For example, America/New_York.</span></label>
              <div className="form-actions"><button type="submit" disabled={saving}>{editingId ? 'Save location' : 'Add location'}</button>{editingId && <button type="button" className="secondary" onClick={() => { setEditingId(''); setLocationDraft(emptyLocation); }}>Cancel</button>}</div>
            </form>}
          </section>}
        </div>
      </main>
    </div>
  );
}

function UserAdmin({ locations, session }: { locations: Location[]; session: Session }) {
  const [users, setUsers] = useState<User[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<string>('Tech');
  const [location, setLocation] = useState(session.active_location_id ?? '');
  const [selectedUser, setSelectedUser] = useState('');
  const [pin, setPin] = useState('');
  const [badgeValue, setBadgeValue] = useState('');
  const load = useCallback(async () => setUsers(await request<User[]>('/api/v1/users')), []);
  useEffect(() => { void load().catch((reason: unknown) => setError(message(reason))); }, [load]);
  async function perform(action: () => Promise<unknown>, success: string) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); await load(); setNotice(success); } catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  }
  const roleLocation = role === 'SuperAdmin' ? null : location;
  const roleControls = <>
    <label className="field">Role<select value={role} onChange={(event) => setRole(event.target.value)}>{roleNames.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
    {role !== 'SuperAdmin' && <label className="field">Location<select value={location} required onChange={(event) => setLocation(event.target.value)}><option value="">Choose a location</option>{locations.filter((item) => item.is_active).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
  </>;
  return <section className="panel" aria-labelledby="users-heading">
    <h2 id="users-heading">Users and roles</h2>
    {error && <p className="alert error" role="alert">{error}</p>}{notice && <p className="alert" role="status">{notice}</p>}
    <ul className="location-list">{users.map((user) => <li key={user.id}><div><strong>{user.display_name}</strong><p>{user.email || 'No email'}{!user.is_active && ' · Inactive'}</p></div></li>)}</ul>
    <form className="location-form" onSubmit={(event) => { event.preventDefault(); void perform(async () => { await request('/api/v1/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ display_name: name, email, password, role, location_id: roleLocation }) }); setName(''); setEmail(''); setPassword(''); }, 'User added.'); }}>
      <h3>Add user</h3><label className="field">Name<input required value={name} onChange={(event) => setName(event.target.value)} /></label><label className="field">Email<input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label><label className="field">Password (at least 12 characters)<input type="password" autoComplete="new-password" required minLength={12} value={password} onChange={(event) => setPassword(event.target.value)} /></label>{roleControls}<button disabled={busy}>Add user</button>
    </form>
    <form className="location-form" onSubmit={(event) => { event.preventDefault(); void perform(() => request(`/api/v1/users/${encodeURIComponent(selectedUser)}/role`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role, location_id: roleLocation }) }), 'Role assigned.'); }}>
      <h3>Assign a role</h3><label className="field">User<select required value={selectedUser} onChange={(event) => setSelectedUser(event.target.value)}><option value="">Choose a user</option>{users.map((user) => <option key={user.id} value={user.id}>{user.display_name}</option>)}</select></label>{roleControls}<div className="row-actions"><button disabled={busy}>Assign role</button><button type="button" className="secondary" disabled={busy || !selectedUser || (role !== 'SuperAdmin' && !location)} onClick={() => { if (window.confirm('Remove this role?')) void perform(() => request(`/api/v1/users/${encodeURIComponent(selectedUser)}/role`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role, location_id: roleLocation }) }), 'Role removed.'); }}>Remove role</button></div>
    </form>
    <form className="location-form" onSubmit={(event) => { event.preventDefault(); void perform(async () => { await request(`/api/v1/users/${encodeURIComponent(selectedUser)}/pin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) }); setPin(''); }, 'PIN reset.'); }}>
      <h3>Reset a PIN</h3><label className="field">User<select required value={selectedUser} onChange={(event) => setSelectedUser(event.target.value)}><option value="">Choose a user</option>{users.map((user) => <option key={user.id} value={user.id}>{user.display_name}</option>)}</select></label><label className="field">New four-digit PIN<input required type="password" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} autoComplete="off" value={pin} onChange={(event) => setPin(event.target.value)} /></label><button disabled={busy}>Reset PIN</button>
    </form>
    <form className="location-form" onSubmit={(event) => { event.preventDefault(); void perform(async () => { await request(`/api/v1/users/${encodeURIComponent(selectedUser)}/badge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ badge: badgeValue }) }); setBadgeValue(''); }, 'Badge set.'); }}>
      <h3>Set a badge</h3><label className="field">User<select required value={selectedUser} onChange={(event) => setSelectedUser(event.target.value)}><option value="">Choose a user</option>{users.map((user) => <option key={user.id} value={user.id}>{user.display_name}</option>)}</select></label><label className="field">Badge barcode<input required autoComplete="off" maxLength={256} value={badgeValue} onChange={(event) => setBadgeValue(event.target.value)} /></label><button disabled={busy}>Set badge</button>
    </form>
  </section>;
}

type SetupStatus = { needs_setup: boolean; has_organization: boolean; has_location: boolean; has_branding: boolean; has_admin: boolean };

function SetupWizard({ status, request, onDone }: { status: SetupStatus; request: <T>(url: string, init?: RequestInit) => Promise<T>; onDone: (email: string) => void }) {
  const [organizationName, setOrganizationName] = useState('');
  const [locationName, setLocationName] = useState('');
  const [locationCode, setLocationCode] = useState('MAIN');
  const [locationTimezone, setLocationTimezone] = useState('UTC');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await request('/api/v1/setup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(status.has_organization ? {} : { organization_name: organizationName || 'ShopBear' }),
          ...(status.has_location ? {} : { location_name: locationName || 'Main location', location_code: locationCode || 'MAIN', location_timezone: locationTimezone || 'UTC' }),
          display_name: displayName, email, password,
        }),
      });
      onDone(email);
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  }
  return <>
    <h1>Set up your shop</h1>
    <p>Create the first administrator. You can add more users and locations after you sign in.</p>
    {error && <p className="alert error" role="alert">{error}</p>}
    <form className="location-form" onSubmit={(event) => void submit(event)} aria-label="First-run setup">
      {!status.has_organization && <label className="field">Shop name<input required maxLength={200} value={organizationName} onChange={(event) => setOrganizationName(event.target.value)} placeholder="ShopBear" /></label>}
      {!status.has_location && <>
        <label className="field">First location name<input required maxLength={200} value={locationName} onChange={(event) => setLocationName(event.target.value)} placeholder="Main location" /></label>
        <label className="field">Location code<input required maxLength={40} value={locationCode} onChange={(event) => setLocationCode(event.target.value)} /></label>
        <label className="field">Time zone<input required value={locationTimezone} onChange={(event) => setLocationTimezone(event.target.value)} /><span className="hint">For example, America/New_York.</span></label>
      </>}
      <label className="field">Your name<input required maxLength={200} autoComplete="name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></label>
      <label className="field">Email<input type="email" required autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
      <label className="field">Password (at least 12 characters)<input type="password" required minLength={12} maxLength={1024} autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      <button disabled={busy}>{busy ? 'Setting up…' : 'Create administrator'}</button>
    </form>
  </>;
}

function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
  const [setupComplete, setSetupComplete] = useState(false);
  const [checking, setChecking] = useState(true);
  const [branding, setBranding] = useState<PublicBranding | null>(null);
  const [locations, setLocations] = useState<Location[]>([]);
  const [mode, setMode] = useState<'password' | 'pin' | 'badge'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [badge, setBadge] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<'settings' | 'users' | 'customers' | 'inventory' | 'work-orders' | 'procurement' | 'pos' | 'invoices' | 'timeclock' | 'reports' | 'fulfillment' | 'admin'>('customers');
  const [customerDraft, setCustomerDraft] = useState(false);
  const [customerBusy, setCustomerBusy] = useState(false);
  const [inventoryDraft, setInventoryDraft] = useState(false);
  const [inventoryBusy, setInventoryBusy] = useState(false);
  const [workOrdersDraft, setWorkOrdersDraft] = useState(false);
  const [workOrdersBusy, setWorkOrdersBusy] = useState(false);
  const [procurementDraft, setProcurementDraft] = useState(false);
  const [procurementBusy, setProcurementBusy] = useState(false);
  const [themePref, setThemePref] = useState<ThemePreference>(() => loadThemePreference());
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true,
  );
  const refreshSession = useCallback(async () => {
    const current = await request<Session>('/api/v1/auth/me');
    setSession(current);
    return current;
  }, []);
  const handleBrandingSaved = useCallback((savedLocationId: string | null, saved: Branding) => {
    const activeLoc = session?.active_location_id ?? null;
    if (savedLocationId === null || savedLocationId === activeLoc) {
      const publicColors = Object.fromEntries(colorFields.map(([key]) => [key, saved[key]])) as BrandColors;
      setBranding({ ...publicColors, brand_name: saved.brand_name, logo_url: saved.logo_url, favicon_asset_id: saved.favicon_asset_id });
    }
  }, [session?.active_location_id]);
  const changeTheme = useCallback((next: ThemePreference) => {
    setThemePref(next);
    saveThemePreference(next);
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    void refreshSession().catch((reason: unknown) => { if (!(reason instanceof RequestError && reason.status === 401)) setError(message(reason)); }).finally(() => setChecking(false));
    void request<SetupStatus>('/api/v1/setup/status').then(setSetupStatus).catch(() => {});
    void request<PublicBranding>('/api/v1/branding').then(setBranding).catch(() => {});
  }, [refreshSession]);
  useEffect(() => {
    const root = document.documentElement;
    const resolved = resolveTheme(themePref, branding, systemDark);
    root.dataset.theme = resolved.effectiveMode;
    root.style.colorScheme = resolved.colorScheme;
    for (const [key] of colorFields) {
      root.style.setProperty(`--brand-${key.replaceAll('_', '-')}`, resolved.colors[key]);
    }
    document.title = branding?.brand_name || 'ShopBear';
    const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (favicon) favicon.href = branding?.favicon_asset_id ? `/api/v1/media/${branding.favicon_asset_id}` : '/shopbear-icon.svg';
  }, [branding, themePref, systemDark]);
  useEffect(() => {
    if (!session) { setLocations([]); return; }
    void request<Location[]>('/api/v1/locations').then(setLocations).catch((reason: unknown) => setError(message(reason)));
    const query = session.active_location_id ? `?location_id=${encodeURIComponent(session.active_location_id)}` : '';
    void request<PublicBranding>(`/api/v1/branding${query}`).then(setBranding).catch(() => {});
  }, [session]);
  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const endpoint = mode === 'password' ? 'login' : mode;
      const body = mode === 'password' ? { email, password } : mode === 'pin' ? { pin } : { badge };
      await request(`/api/v1/auth/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      setPassword(''); setPin(''); setBadge(''); await refreshSession();
    } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  }
  function leaveCurrentPage(): boolean {
    if (page === 'customers') return !customerBusy && (!customerDraft || window.confirm('Discard unsaved customer changes?'));
    if (page === 'inventory') return !inventoryBusy && (!inventoryDraft || window.confirm('Discard unsaved inventory changes?'));
    if (page === 'work-orders') return !workOrdersBusy && (!workOrdersDraft || window.confirm('Discard unsaved work order changes?'));
    if (page === 'procurement') return !procurementBusy && (!procurementDraft || window.confirm('Discard unsaved procurement changes?'));
    return true;
  }
  function changePage(next: 'settings' | 'users' | 'customers' | 'inventory' | 'work-orders' | 'procurement' | 'pos' | 'invoices' | 'timeclock' | 'reports' | 'fulfillment' | 'admin') {
    if (next !== page && !leaveCurrentPage()) return;
    setPage(next);
  }
  async function switchLocation(id: string) {
    if (!leaveCurrentPage()) return;
    setBusy(true); setError('');
    try { await request('/api/v1/auth/location', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ location_id: id }) }); await refreshSession(); }
    catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  }
  async function signOut() {
    if (!leaveCurrentPage()) return;
    setBusy(true); setError('');
    try { await request('/api/v1/auth/logout', { method: 'POST' }); setSession(null); setPage('customers'); }
    catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  }
  const themeOptions = (
    <>
      <option value="brand">Shop default</option>
      <option value="system">System</option>
      {THEME_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
    </>
  );
  const brand = <div className="brand"><img src={branding?.logo_url || '/shopbear-icon.svg'} alt="" className="brand-logo" /><span>{branding?.brand_name || 'ShopBear'}</span></div>;
  if (checking) return <main className="login-page"><p role="status">Checking sign-in…</p></main>;
  if (!session && setupStatus?.needs_setup) return <main className="login-page"><section className="panel login-panel"><div className="login-header">{brand}</div><SetupWizard status={setupStatus} request={request} onDone={(newEmail) => { setSetupStatus({ ...setupStatus, needs_setup: false, has_admin: true }); setSetupComplete(true); setEmail(newEmail); setMode('password'); }} /></section></main>;
  if (!session) return <main className="login-page"><section className="panel login-panel"><div className="login-header">{brand}<select className="login-theme-select" aria-label="Theme" value={themePref} onChange={(event) => { if (isThemePreference(event.target.value)) changeTheme(event.target.value); }}>{themeOptions}</select></div><h1>Sign in</h1><p>Choose how you want to sign in.</p>
    {setupComplete && <p className="alert" role="status">Setup complete. Sign in with your new account.</p>}
    <div className="login-modes" aria-label="Sign-in method">{(['password', 'pin', 'badge'] as const).map((item) => <button type="button" className={mode === item ? '' : 'secondary'} key={item} aria-pressed={mode === item} onClick={() => { setMode(item); setError(''); }}>{item === 'password' ? 'Email' : item === 'pin' ? 'PIN' : 'Badge'}</button>)}</div>
    {error && <p className="alert error" role="alert">{error}</p>}
    <form className="location-form" onSubmit={(event) => void signIn(event)}>
      {mode === 'password' && <><label className="field">Email<input type="email" required autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} /></label><label className="field">Password<input type="password" required autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label></>}
      {mode === 'pin' && <><label className="field">Four-digit PIN<input type="password" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} required autoComplete="off" value={pin} onChange={(event) => setPin(event.target.value.replace(/[^0-9]/g, ''))} /></label><div className="keypad" aria-label="PIN keypad">{['1','2','3','4','5','6','7','8','9','Clear','0','Delete'].map((key) => <button type="button" className="secondary" key={key} onClick={() => setPin((value) => key === 'Clear' ? '' : key === 'Delete' ? value.slice(0, -1) : (value + key).slice(0, 4))}>{key}</button>)}</div></>}
      {mode === 'badge' && <label className="field">Badge barcode<input required autoComplete="off" value={badge} onChange={(event) => setBadge(event.target.value)} /></label>}
      <button disabled={busy}>Sign in</button>
    </form>
  </section></main>;
  const canSettings = session.permissions.includes('settings.branding.write') || session.permissions.includes('locations.write');
  const canUsers = session.permissions.includes('users.manage');
  const canCustomers = session.permissions.includes('customers.read');
  const canWriteCustomers = session.permissions.includes('customers.write');
  const canInventory = session.permissions.includes('inventory.read');
  const canWorkOrders = session.permissions.includes('work_orders.read');
  const canProcurement = session.permissions.includes('procurement.read');
  const canPos = session.permissions.includes('pos.read');
  const canInvoices = session.permissions.includes('invoices.read');
  const canTimeclock = session.permissions.includes('timeclock.read');
  const canExpenses = session.permissions.includes('expenses.read') || session.permissions.includes('expenses.write') || session.permissions.includes('expenses.manage');
  const canReportsView = session.permissions.includes('reports.read');
  const canTax = session.permissions.includes('tax.manage');
  const canFulfillment = session.permissions.includes('fulfillment.read');
  const canAdmin = session.permissions.includes('backups.read');
  return <div className="app"><header className="topbar">{brand}<div className="topbar-controls"><span className="topbar-user">{session.user.display_name}</span><label className="compact-field">Active location<select value={session.active_location_id ?? ''} disabled={busy || customerBusy || inventoryBusy || workOrdersBusy || procurementBusy} onChange={(event) => void switchLocation(event.target.value)}><option value="" disabled>Choose a location</option>{locations.filter((location) => location.is_active).map((location) => <option value={location.id} key={location.id}>{location.name}</option>)}</select></label><label className="compact-field">Theme<select value={themePref} onChange={(event) => { if (isThemePreference(event.target.value)) changeTheme(event.target.value); }}>{themeOptions}</select></label><button type="button" className="secondary" disabled={busy} onClick={() => void signOut()}>Sign out</button></div></header>
    <nav className="shell-nav" aria-label="Main navigation">{canWorkOrders && <button type="button" className={page === 'work-orders' ? '' : 'secondary'} onClick={() => changePage('work-orders')}>Work orders</button>}{canProcurement && <button type="button" className={page === 'procurement' ? '' : 'secondary'} onClick={() => changePage('procurement')}>Procurement</button>}{canFulfillment && <button type="button" className={page === 'fulfillment' ? '' : 'secondary'} onClick={() => changePage('fulfillment')}>Fulfillment</button>}{canPos && <button type="button" className={page === 'pos' ? '' : 'secondary'} onClick={() => changePage('pos')}>POS</button>}{(canExpenses || canReportsView) && <button type="button" className={page === 'reports' ? '' : 'secondary'} onClick={() => changePage('reports')}>Expenses &amp; reports</button>}{canTimeclock && <button type="button" className={page === 'timeclock' ? '' : 'secondary'} onClick={() => changePage('timeclock')}>Time clock</button>}{canInvoices && <button type="button" className={page === 'invoices' ? '' : 'secondary'} onClick={() => changePage('invoices')}>Invoices</button>}{canInventory && <button type="button" className={page === 'inventory' ? '' : 'secondary'} onClick={() => changePage('inventory')}>Inventory</button>}{canCustomers && <button type="button" className={page === 'customers' ? '' : 'secondary'} onClick={() => changePage('customers')}>Customers</button>}{canSettings && <button type="button" className={page === 'settings' ? '' : 'secondary'} onClick={() => changePage('settings')}>Settings</button>}{canUsers && <button type="button" className={page === 'users' ? '' : 'secondary'} onClick={() => changePage('users')}>Users</button>}{canAdmin && <button type="button" className={page === 'admin' ? '' : 'secondary'} onClick={() => changePage('admin')}>Admin</button>}</nav>
    {error && <div className="alert error" role="alert">{error}</div>}
    {page === 'fulfillment' && canFulfillment ? <Fulfillment key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('fulfillment.write')} request={request} onBusyChange={() => undefined} /> : page === 'reports' && (canExpenses || canReportsView) ? <Reports key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canExpenseWrite={session.permissions.includes('expenses.write')} canExpenseManage={session.permissions.includes('expenses.manage')} canReportsManage={session.permissions.includes('reports.manage')} canReports={canReportsView} request={request} onBusyChange={() => undefined} /> : page === 'timeclock' && canTimeclock ? <Timeclock key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('timeclock.write')} canManage={session.permissions.includes('timeclock.manage')} request={request} onBusyChange={() => undefined} /> : page === 'invoices' && canInvoices ? <Invoices key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('invoices.write')} canTax={canTax} request={request} onBusyChange={() => undefined} /> : page === 'pos' && canPos ? <Pos key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('pos.write')} canRegisters={session.permissions.includes('pos.registers.manage')} request={request} onBusyChange={() => undefined} /> : page === 'work-orders' && canWorkOrders ? <WorkOrders key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('work_orders.write')} canStage={session.permissions.includes('work_orders.stage')} canQuote={session.permissions.includes('quotes.write')} canTask={session.permissions.includes('sales_tasks.write')} canTimerRead={session.permissions.includes('timeclock.read')} canTimerWrite={session.permissions.includes('timeclock.write')} request={request} onDraftChange={setWorkOrdersDraft} onBusyChange={setWorkOrdersBusy} /> : page === 'procurement' && canProcurement ? <Procurement key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('procurement.write')} canReceive={session.permissions.includes('procurement.receive')} isGlobal={session.roles.includes('SuperAdmin')} request={request} onDraftChange={setProcurementDraft} onBusyChange={setProcurementBusy} /> : page === 'inventory' && canInventory ? <Inventory key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('inventory.write')} canCatalogWrite={session.roles.includes('SuperAdmin') && session.permissions.includes('inventory.write')} canAdjust={session.permissions.includes('inventory.adjust')} request={request} onDraftChange={setInventoryDraft} onBusyChange={setInventoryBusy} /> : page === 'customers' && canCustomers ? <Customers key={session.active_location_id ?? 'none'} locations={locations} activeLocationId={session.active_location_id} canWrite={canWriteCustomers} request={request} onDraftChange={setCustomerDraft} onBusyChange={setCustomerBusy} /> : page === 'users' && canUsers ? <main className="page"><UserAdmin session={session} locations={locations} /></main> : page === 'settings' && canSettings ? <Settings session={session} onBrandingSaved={handleBrandingSaved} /> : page === 'admin' && canAdmin ? <Admin canManage={session.permissions.includes('backups.manage')} request={request} onBusyChange={() => undefined} /> : canCustomers ? <Customers key={session.active_location_id ?? 'none'} locations={locations} activeLocationId={session.active_location_id} canWrite={canWriteCustomers} request={request} onDraftChange={setCustomerDraft} onBusyChange={setCustomerBusy} /> : canInventory ? <Inventory key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('inventory.write')} canCatalogWrite={session.roles.includes('SuperAdmin') && session.permissions.includes('inventory.write')} canAdjust={session.permissions.includes('inventory.adjust')} request={request} onDraftChange={setInventoryDraft} onBusyChange={setInventoryBusy} /> : canWorkOrders ? <WorkOrders key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('work_orders.write')} canStage={session.permissions.includes('work_orders.stage')} canQuote={session.permissions.includes('quotes.write')} canTask={session.permissions.includes('sales_tasks.write')} canTimerRead={session.permissions.includes('timeclock.read')} canTimerWrite={session.permissions.includes('timeclock.write')} request={request} onDraftChange={setWorkOrdersDraft} onBusyChange={setWorkOrdersBusy} /> : canProcurement ? <Procurement key={session.active_location_id ?? 'none'} locationId={session.active_location_id} canWrite={session.permissions.includes('procurement.write')} canReceive={session.permissions.includes('procurement.receive')} isGlobal={session.roles.includes('SuperAdmin')} request={request} onDraftChange={setProcurementDraft} onBusyChange={setProcurementBusy} /> : canSettings ? <Settings session={session} onBrandingSaved={handleBrandingSaved} /> : canUsers ? <main className="page"><UserAdmin session={session} locations={locations} /></main> : <main className="page"><h1>Welcome, {session.user.display_name}</h1><p>You have no pages available.</p></main>}
  </div>;
}

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');
createRoot(root).render(<StrictMode><App /></StrictMode>);
