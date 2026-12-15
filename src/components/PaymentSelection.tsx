import React from 'react';

interface PaymentSelectionProps {
  reference: string;
  total: number;
  onPayFast: () => void;
  onManualEFT: () => void;
  onVoucherComplete?: () => void;
  /** Back to the summary. Only offered while the booking has not been created yet. */
  onBack?: () => void;
  disabled?: boolean;
}

export function PaymentSelection({ reference, total, onPayFast, onManualEFT, onVoucherComplete, onBack, disabled = false }: PaymentSelectionProps) {
  const voucherCovered = total <= 0;
  return (
    <div className="card" style={{ maxWidth: '600px', margin: '0 auto', textAlign: 'center' }}>
      <h2 style={{ fontSize: '1.5rem', marginBottom: '1.5rem' }}>Step 6: Payment Method</h2>
      <p style={{ marginBottom: '1.5rem', fontSize: '1.1rem' }}>Total to pay: <strong>R {Number(total).toFixed(2)}</strong></p>
      {!reference && (
        <p style={{ marginBottom: '1.5rem', color: 'var(--text-muted)' }}>
          {voucherCovered
            ? 'Your booking is made, and your places reserved, when you confirm below.'
            : 'Your booking is made, and your places, hut or table reserved, when you choose how to pay.'}
        </p>
      )}
      {voucherCovered ? (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <div style={{ background: '#ecfdf5', color: '#065f46', border: '1px solid #a7f3d0', borderRadius: 8, padding: '1rem' }}>Your voucher covers the full booking amount. No payment is required.</div>
          <button className="btn btn-primary" style={{ padding: '1rem', fontSize: '1.1rem' }} onClick={onVoucherComplete} disabled={disabled}>{disabled ? 'Issuing tickets...' : 'Confirm and issue tickets now'}</button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <button className="btn btn-primary" style={{ padding: '1rem', fontSize: '1.1rem' }} onClick={onPayFast} disabled={disabled}>{disabled ? 'Please wait...' : 'Pay Online securely via PayFast'}</button>
          <button className="btn" style={{ border: '1px solid var(--border-color)', padding: '1rem', fontSize: '1.1rem' }} onClick={onManualEFT} disabled={disabled}>Manual EFT (Upload Proof Later)</button>
        </div>
      )}
      {onBack && <button className="btn" style={{ marginTop: '1rem', width: '100%', border: '1px solid var(--border-color)' }} onClick={onBack} disabled={disabled}>Back</button>}
    </div>
  );
}
