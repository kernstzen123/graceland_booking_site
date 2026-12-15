'use client';

import { PageHeader } from '@/components/admin/AdminShell';
import { useEffect, useState } from 'react';
import { supabaseBrowser } from '@/lib/supabase-browser';
import { useConfirm } from '@/components/ConfirmDialog';

type Proof = { id: string; file_url: string; signed_url: string | null; hold_lapsed?: boolean; status: string; admin_notes: string | null; uploaded_at: string; bookings?: { reference: string; visit_date: string; total_amount: number; amount_due?: number; status?: string; expires_at?: string; attention_reason?: string | null; customers?: { first_name: string; last_name: string; email: string } | { first_name: string; last_name: string; email: string }[]; booking_items?: Array<{ quantity: number; subtotal: number; metadata: { name?: string } | null; packages?: Array<{ name: string }>; huts?: Array<{ name: string }> }> } | { reference: string; visit_date: string; total_amount: number; amount_due?: number; status?: string; expires_at?: string; attention_reason?: string | null; customers?: { first_name: string; last_name: string; email: string } | { first_name: string; last_name: string; email: string }[]; booking_items?: Array<{ quantity: number; subtotal: number; metadata: { name?: string } | null; packages?: Array<{ name: string }>; huts?: Array<{ name: string }> }> }[] };

export default function ReviewProofs() {
  const [status, setStatus] = useState('PENDING');
  const [proofs, setProofs] = useState<Proof[]>([]);
  const [message, setMessage] = useState('Loading proofs…');
  const [notice, setNotice] = useState<{ text: string; warning: boolean } | null>(null);
  const [actionMessage, setActionMessage] = useState<{ proofId: string; text: string; type: 'success' | 'warning' | 'error'; canForce?: boolean } | null>(null);
  const { confirm, dialog } = useConfirm();
  const load = async () => { const session = (await supabaseBrowser.auth.getSession()).data.session; if (!session) return; const res = await fetch(`/api/admin/proofs?status=${status}`, { headers: { Authorization: `Bearer ${session.access_token}` }, cache: 'no-store' }); const data = await res.json(); if (!res.ok) throw new Error(data.error); setProofs(data.proofs); setMessage(data.proofs.length ? '' : 'No proofs in this queue.'); };
  // eslint-disable-next-line react-hooks/exhaustive-deps, react-hooks/set-state-in-effect -- Initial data fetch on mount; setState is asynchronous
  useEffect(() => { load().catch(error => setMessage(error.message)); }, [status]);
  const act = async (proof: Proof, action: 'approve' | 'reject', force = false) => {
    const booking = Array.isArray(proof.bookings) ? proof.bookings[0] : proof.bookings;
    let reason = '';
    if (action === 'reject') {
      const result = await confirm({ title: 'Reject proof of payment', message: `Reject the proof of payment for ${booking?.reference || 'this booking'}?`, confirmLabel: 'Reject proof', tone: 'danger', promptLabel: 'Reason for rejection (emailed to the customer)', promptPlaceholder: 'e.g. Amount does not match, unclear reference...', promptRequired: true });
      if (!result.confirmed) return;
      reason = result.value;
    }
    if (action === 'approve' && !force) {
      const result = await confirm({ title: 'Approve proof of payment', message: `Approve ${booking?.reference || 'this proof'} and issue tickets?`, confirmLabel: 'Approve', tone: 'primary' });
      if (!result.confirmed) return;
    }
    if (force) {
      const result = await confirm({ title: 'Force approve', message: `The day may be at capacity. Are you sure you want to force-approve ${booking?.reference || 'this proof'}?`, confirmLabel: 'Force approve', tone: 'danger' });
      if (!result.confirmed) return;
    }
    setActionMessage(null);
    setNotice(null);
    const session = (await supabaseBrowser.auth.getSession()).data.session;
    if (!session) return;
    const res = await fetch('/api/admin/proofs', { method: 'POST', headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ proofId: proof.id, action, reason, force }) });
    const data = await res.json();
    if (!res.ok) {
      if (data.capacityExceeded) {
        // Admins get the option to force-approve
        setActionMessage({ proofId: proof.id, text: data.error, type: 'warning', canForce: data.canForce === true });
        return;
      }
      if (res.status === 409) {
        setActionMessage({ proofId: proof.id, text: data.error, type: 'error' });
        return;
      }
      setMessage(data.error);
      return;
    }
    if (data.emailSent === false && data.message) {
      setActionMessage({ proofId: proof.id, text: data.message, type: 'warning' });
    }
    // A rejected proof leaves the list, so say here whether the customer was emailed.
    if (action === 'reject' && data.message) setNotice({ text: `${booking?.reference || 'Proof'}: ${data.message}`, warning: !String(data.message).includes('was emailed') });
    await load();
  };
  return <main className="container" style={{ padding: '2rem 1rem' }}>
    <PageHeader eyebrow="Bookings" title="Proofs of payment" description="Check EFT payment proofs and approve or reject them." actions={<select aria-label="Show proofs" value={status} onChange={e => setStatus(e.target.value)} style={{ padding: '0.7rem', border: '1px solid var(--border-color)', borderRadius: 8 }}><option value="PENDING">Pending</option><option value="APPROVED">Approved</option><option value="REJECTED">Rejected</option></select>} />
    {notice && <div className="card" role="status" style={{ marginBottom: '1rem', borderLeft: `4px solid ${notice.warning ? '#d97706' : '#16a34a'}` }}>{notice.text}</div>}
    {message && <div className="card" style={{ marginBottom: '1rem', color: 'var(--text-muted)' }}>{message}</div>}
    <div style={{ display: 'grid', gap: '1rem' }}>{proofs.map(proof => { const booking = Array.isArray(proof.bookings) ? proof.bookings[0] : proof.bookings; const customer = booking && (Array.isArray(booking.customers) ? booking.customers[0] : booking.customers); const displayAmount = Number(booking?.amount_due ?? booking?.total_amount ?? 0); return <article className="card" key={proof.id}>
      <div style={{ marginBottom: '1rem' }}>
        <h2 style={{ color: 'var(--primary)' }}>{booking?.reference}</h2>
        <p><strong>{customer ? `${customer.first_name} ${customer.last_name}` : 'Customer'}</strong></p>
        <p style={{ wordBreak: 'break-all', color: 'var(--text-muted)' }}>{customer?.email}</p>
        <p>Visit: {booking?.visit_date} · Amount due: R {displayAmount.toFixed(2)}</p>
        {booking?.booking_items?.map((item, index) => <p key={index} style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>{item.packages?.[0]?.name || item.huts?.[0]?.name || item.metadata?.name || 'Booking item'} × {item.quantity} · R {Number(item.subtotal || 0).toFixed(2)}</p>)}
        <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Uploaded {new Date(proof.uploaded_at).toLocaleString()}</p>
        {status === 'PENDING' && proof.hold_lapsed && <p className="callout callout-warning" style={{ margin: '0.75rem 0 0' }}>This booking&apos;s reservation has lapsed, so its places are not held. Approving it re-checks that the date, seating and any voucher are still available.</p>}
        {booking?.attention_reason && <p className="callout callout-danger" style={{ margin: '0.75rem 0 0', whiteSpace: 'pre-line' }}>{booking.attention_reason}</p>}
        {proof.signed_url && <a href={proof.signed_url} target="_blank" rel="noreferrer" className="btn" style={{ marginTop: '0.75rem', border: '1px solid var(--border-color)', display: 'inline-flex' }}>Preview document</a>}
      </div>
      {actionMessage?.proofId === proof.id && (
        <div style={{ padding: '0.75rem', borderRadius: 8, marginBottom: '0.75rem', background: actionMessage.type === 'warning' ? '#fff7ed' : actionMessage.type === 'error' ? '#fef2f2' : '#f0fdf4', color: actionMessage.type === 'warning' ? '#9a3412' : actionMessage.type === 'error' ? '#991b1b' : '#065f46' }}>
          <p>{actionMessage.text}</p>
          {actionMessage.type === 'warning' && actionMessage.canForce && (
            <button className="btn" style={{ marginTop: '0.5rem', color: '#b91c1c', border: '1px solid #b91c1c' }} onClick={() => act(proof, 'approve', true)}>Force approve (ADMIN only)</button>
          )}
        </div>
      )}
      {status === 'PENDING' && <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}><button className="btn" style={{ color: 'var(--danger)', border: '1px solid var(--danger)', flex: '1 1 120px' }} onClick={() => act(proof, 'reject')}>Reject</button><button className="btn btn-primary" style={{ flex: '1 1 120px' }} onClick={() => act(proof, 'approve')}>Approve &amp; issue tickets</button></div>}
    </article>; })}</div>
    {dialog}
  </main>;
}
