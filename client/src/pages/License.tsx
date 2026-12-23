import { useEffect, useState } from 'react';
import { api } from '../lib';
import { Icon, useToast } from '../ui';

/* Watchkeel licence (server/src/license.js). Signed-in staff only; with no licence key set there is nothing to show. */
export type LicenseView = {
  configured: boolean; mode: 'full' | 'readonly' | 'suspended'; reason: string; warning: string; banner: string; holder: string; model: string;
  updates: string; updatesUntil: string; checkedAt: string | null; expires: string | null; lastTry: string | null; lastTryOk: boolean | null; lastError: string;
};

export function useLicense(): [LicenseView | null, (v: LicenseView) => void] {
  const [lic, setLic] = useState<LicenseView | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api<LicenseView>('/staff/license').then((v) => { if (alive) setLic(v); }).catch(() => {});
    load();
    const t = setInterval(load, 10 * 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  return [lic, setLic];
}

/** The line at the top of every staff page: the read-only or suspended reason, or Watchkeel's warning. */
export function LicenseBanner() {
  const [lic] = useLicense();
  if (!lic?.configured || !lic.banner) return null;
  const off = lic.mode !== 'full';
  return (
    <div className="claims"><div className="row claim" role="status" style={off ? { borderColor: 'rgba(255,90,90,.6)', background: 'rgba(255,90,90,.1)' } : undefined}>
      <Icon name={off ? 'lock' : 'bell'} size={16} />
      <span className="grow">{off ? <b>{lic.mode === 'readonly' ? 'Read-only. ' : 'Suspended. '}</b> : null}{lic.banner}</span>
    </div></div>
  );
}

const MODE_WORDS = { full: 'Active', readonly: 'Read-only', suspended: 'Suspended' };
const at = (iso?: string | null) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');

/** Settings > Business > Licence: mode, holder, last checked, updates until, and a re-check. */
export function LicensePanel() {
  const [lic, setLic] = useLicense(); const toast = useToast();
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    try { const v = await api<LicenseView>('/staff/license/check', { method: 'POST' }); setLic(v); toast(v.lastTryOk ? 'Licence checked' : `Could not check: ${v.lastError}`, v.lastTryOk ? 'ok' : 'err'); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <section className="panel"><div className="panel-h"><h3>Licence</h3></div><div className="panel-b stack" style={{ fontSize: 14 }}>
      {!lic ? <p className="muted" style={{ margin: 0 }}>Loading…</p> : !lic.configured ? (
        <p className="muted" style={{ margin: 0 }}>No Watchkeel licence is set up on this server, so nothing is checked.</p>
      ) : (<>
        <div><b>{MODE_WORDS[lic.mode] || lic.mode}</b>{lic.holder ? ` · ${lic.holder}` : ''}{lic.model === 'handover' ? ' · handed over' : ''}</div>
        {lic.banner && <p style={{ margin: 0 }}>{lic.banner}</p>}
        <div className="muted">Last checked: {at(lic.checkedAt)}{lic.expires ? ` · good until ${at(lic.expires)}` : ''}</div>
        {lic.updatesUntil && <div className="muted">Updates until: {lic.updatesUntil}{lic.updates === 'lapsed' ? ' (ended)' : ''}</div>}
        {lic.lastTry && lic.lastTryOk === false && <div className="muted">Last try {at(lic.lastTry)}: {lic.lastError}</div>}
        <button type="button" className="btn" disabled={busy} onClick={check}><Icon name="check" size={16} />{busy ? 'Checking…' : 'Check now'}</button>
      </>)}
    </div></section>
  );
}
