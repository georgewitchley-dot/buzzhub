// Sent emails (round 59): every email BuzzHub sent or tried to send, newest first, for owners and managers.
// GET /staff/emails?status=&kind=&days=, GET /staff/emails/:id (the email itself), POST /staff/emails/:id/retry.
import { useState } from 'react';
import { api } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const when = (at: string) => new Date(`${String(at).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const kb = (n: number) => (n < 1024 ? `${n} bytes` : `${Math.round(n / 1024)} KB`);
const kindName = (k: string) => (k === 'email' ? 'Other' : k.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()));

function Status({ e }: { e: any }) {
  if (e.status === 'sent') return <span className="chip teal">Sent</span>;
  if (e.resent) return <span className="chip" title="It went out when it was tried again.">Failed, sent later</span>;
  return <span className="chip rose">Failed</span>;
}

function EmailView({ id, onClose, onRetry }: { id: number; onClose: () => void; onRetry: (id: number) => void }) {
  const [d] = useLive(['emails'], () => api(`/staff/emails/${id}`), [id]);
  return (
    <Modal title={d ? d.subject : 'Email'} onClose={onClose} width={620}>
      {!d ? <div className="muted">Loading…</div> : <div className="stack">
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <div className="grow"><div><b>To:</b> {d.to}</div><div className="dim" style={{ fontSize: 13 }}>{kindName(d.kind)} · {when(d.at)}</div></div>
          <Status e={d} />
          {d.canRetry && <button className="btn primary" onClick={() => onRetry(d.id)}>Try again</button>}
        </div>
        {d.error && <div className="panel" style={{ padding: 10, borderColor: 'var(--rose, #e5484d)' }}><b>Why it failed:</b> {d.error}</div>}
        {d.attempts.length > 1 && <table className="list"><thead><tr><th>Try</th><th>When</th><th>Result</th><th>By</th></tr></thead>
          <tbody>{d.attempts.map((a: any, i: number) => <tr key={a.id}><td>{i + 1}</td><td className="muted">{when(a.at)}</td>
            <td>{a.status === 'sent' ? 'Sent' : `Failed${a.error ? `: ${a.error}` : ''}`}</td><td className="muted">{a.by || 'BuzzHub'}</td></tr>)}</tbody></table>}
        <pre style={{ whiteSpace: 'pre-wrap', fontSize: 13, maxHeight: 360, overflow: 'auto', background: 'var(--panel2, rgba(0,0,0,.04))', padding: 12, borderRadius: 10, margin: 0 }}>{d.text}</pre>
        {d.attachments?.length > 0 && <div className="dim" style={{ fontSize: 13 }}>Attached: {d.attachments.map((a: any) => `${a.filename} (${kb(a.size)})`).join(', ')}
          {!d.attachmentsKept && d.canRetry ? '. They were too big to keep, so trying again sends the email without them.' : ''}</div>}
        {d.bodyCut && <span className="dim" style={{ fontSize: 12.5 }}>This email was very long, so only the start of it was kept.</span>}
      </div>}
    </Modal>
  );
}

export function SentEmails() {
  const toast = useToast();
  const { user } = useCC() as any;
  const ro = user?.role === 'accountant'; // the list only: no email bodies, no retry (round 60)
  const [f, setF] = useState({ status: '', kind: '', days: '30' });
  const qs = `status=${f.status}&kind=${encodeURIComponent(f.kind)}&days=${f.days}`;
  const [d, reload] = useLive(['emails'], () => api(`/staff/emails?${qs}`), [qs]);
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const retry = async (id: number) => {
    setBusy(id);
    try {
      const r = await api(`/staff/emails/${id}/retry`, { method: 'POST', body: {} });
      toast(r.text, r.ok ? 'ok' : 'err');
      reload();
    } catch (e: any) { toast(e.message, 'err'); }
    setBusy(null);
  };
  return (
    <div>
      <PageHead title="Sent emails" sub="Every email BuzzHub sent for you, and the ones that didn't go out. Kept for 90 days.">
        <select className="input" style={{ width: 130 }} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })} aria-label="Sent or failed">
          <option value="">All</option><option value="sent">Sent</option><option value="failed">Failed</option></select>
        <select className="input" style={{ width: 190 }} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} aria-label="Kind of email">
          <option value="">Every kind</option>{(d?.kinds || []).map((k: string) => <option key={k} value={k}>{kindName(k)}</option>)}</select>
        <select className="input" style={{ width: 140 }} value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} aria-label="How far back">
          <option value="1">Last day</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option></select>
      </PageHead>
      {d && !d.emailEnabled && <div className="panel" style={{ padding: 12, marginBottom: 14 }}>Email is not set up, so nothing can be sent right now. Add the email (SMTP) settings in Railway.</div>}
      {d && d.failed24h > 0 && <div className="panel" style={{ padding: 12, marginBottom: 14 }}><span className="chip rose">{d.failed24h} failed</span> in the last 24 hours. Open one to see why, then try it again.</div>}
      <section className="panel">
        {!d ? <div className="panel-b muted">Loading…</div> : d.emails.length === 0 ? <div className="panel empty"><b>No emails</b><span>Nothing matches these filters.</span></div>
          : <table className="list"><thead><tr><th>When</th><th>To</th><th>Subject</th><th>Kind</th><th></th><th></th></tr></thead>
            <tbody>{d.emails.map((e: any) => <tr key={e.id} style={{ cursor: ro ? 'default' : 'pointer' }} onClick={() => !ro && setOpen(e.id)}>
              <td className="muted" style={{ whiteSpace: 'nowrap' }}>{when(e.at)}</td><td>{e.to}</td><td>{e.subject}{e.retryOf && <div className="dim" style={{ fontSize: 11.5 }}>Tried again</div>}{e.attachments?.length > 0 && <div className="dim" style={{ fontSize: 11.5 }}>{e.attachments.length} attachment{e.attachments.length === 1 ? '' : 's'}</div>}</td>
              <td className="muted">{kindName(e.kind)}</td><td><Status e={e} /></td>
              <td onClick={(x) => x.stopPropagation()}>{e.canRetry && !ro && <button className="btn sm" disabled={busy === e.id} onClick={() => retry(e.id)}>{busy === e.id ? 'Sending…' : 'Retry'}</button>}</td></tr>)}</tbody></table>}
      </section>
      {d && d.count >= d.max && <p className="dim" style={{ fontSize: 12.5 }}>Showing the newest {d.max}. Pick a shorter time or a kind to see others.</p>}
      {open !== null && <EmailView id={open} onClose={() => setOpen(null)} onRetry={(id) => { retry(id); }} />}
    </div>
  );
}
