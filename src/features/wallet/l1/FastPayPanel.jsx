import { useEffect, useId, useRef, useState } from 'react';
import { amount } from './format.js';
import { pftInputAtoms } from './lib/tx-builder.js';
import { estimateFastPayFeeAtoms, FASTPAY_MAX_INPUTS, OWNED_DEPOSIT_DEFAULT_FEE_ATOMS } from './lib/fastpay.js';
import { Amount, Notice, Skeleton, Spinner } from './ui.jsx';

export default function FastPayPanel({ client, balances, loading, syncing = false, onRefresh, children }) {
  const [mode, setMode] = useState(''); // '' | 'wrap' | 'unwrap'
  const [inputAmount, setInputAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null);

  // The submit result alone cannot confirm the displayed balances. Wait
  // for a complete read that began after this operation started.
  const account = balances?.pft?.account || balances?.pft;
  const waiting = syncing ||
    (status?.balanceSyncEpoch != null && (balances?.balanceSyncEpoch ?? -1) < status.balanceSyncEpoch) ||
    (status?.wrapSequence != null && Number(account?.sequence ?? 0) < status.wrapSequence);
  const fastpayAtoms = BigInt(balances?.fastpayAtoms ?? 0n);
  const consensusAtoms = BigInt(balances?.consensusAtoms ?? account?.balance ?? 0);
  const totalPftAtoms = BigInt(balances?.totalPftAtoms ?? (fastpayAtoms + consensusAtoms));
  const fastpayShare = totalPftAtoms > 0n ? Number(fastpayAtoms * 10000n / totalPftAtoms) / 100 : 0;
  const objectCount = balances?.ownedObjects?.length ?? 0;
  const needsMerge = Boolean(balances?.needsMerge || objectCount > FASTPAY_MAX_INPUTS);

  const inputRef = useRef(null);
  const formId = useId();
  const wrap = mode === 'wrap';
  const fee = OWNED_DEPOSIT_DEFAULT_FEE_ATOMS;
  const inputs = Math.min(FASTPAY_MAX_INPUTS, Math.max(1, objectCount));
  const unwrapFee = estimateFastPayFeeAtoms({ inputs, operation: 'unwrap' });
  const mergeFee = estimateFastPayFeeAtoms({ inputs });
  const wrapMax = consensusAtoms > fee ? consensusAtoms - fee : 0n;
  const ready = Boolean(balances) && !loading && !waiting && balances.fastpayAvailable !== false;
  let atoms = null;
  let inputError = '';
  if (inputAmount.trim()) {
    try {
      atoms = pftInputAtoms(inputAmount.trim());
      if (wrap && BigInt(atoms) > wrapMax) inputError = 'Maximum after the fee is ' + amount(wrapMax) + ' PFT.';
      if (!wrap && BigInt(atoms) + unwrapFee > fastpayAtoms) inputError = 'Leave enough FastPay PFT for the network fee.';
    } catch {
      inputError = 'Enter a positive amount with up to six decimal places.';
    }
  }
  useEffect(() => {
    if (mode) inputRef.current?.focus();
  }, [mode]);

  function openMode(next) {
    setStatus(null);
    if (mode === next) { setMode(''); setInputAmount(''); return; }
    setMode(next);
    setInputAmount('');
  }

  function fillMax() {
    const spendable = wrap ? wrapMax : fastpayAtoms > unwrapFee ? fastpayAtoms - unwrapFee : 0n;
    setInputAmount(amount(spendable, { min: 0 }).replaceAll(',', ''));
  }

  async function submitAction(event) {
    event.preventDefault();
    if (busy || !mode || !ready || !atoms || inputError) return;
    setBusy(true); setStatus(null);
    try {
      const res = wrap ? await client.wrapToFastPay(atoms) : await client.unwrapFromFastPay(atoms, client.address);
      const action = wrap ? 'Wrap' : 'Unwrap';
      setStatus({
        tone: 'success',
        balanceSyncEpoch: res.balanceSyncEpoch,
        wrapSequence: wrap ? res.sequence : null,
        action,
        text: `${wrap ? 'Wrapped' : 'Unwrapped'} ${amount(res.amountAtoms)} PFT to ${wrap ? 'FastPay' : 'L1'}. Fee ${amount(res.feeAtoms)} PFT.`,
      });
      setMode(''); setInputAmount('');
      await onRefresh?.();
    } catch (error) {
      setStatus({ tone: 'danger', text: error?.message || 'FastPay action failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleMerge() {
    if (busy) return;
    setBusy(true); setStatus(null);
    try {
      const res = await client.mergeFastPay();
      setStatus({ tone: 'success', text: `Consolidated ${res.mergedCount} FastPay objects into 1 object. Fee ${amount(res.feeAtoms)} PFT.` });
      await onRefresh?.();
    } catch (error) {
      setStatus({ tone: 'danger', text: error?.message || 'FastPay merge failed' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="l1-fastpay-box" aria-label="Unified PFT balance">
      <div className="l1-fastpay-head">
        <div>
          <div className="l1-eyebrow">Available balance</div>
          <div className="l1-fastpay-total" data-testid="l1-unified-pft">
            {waiting ? 'Updating…' : loading ? <Skeleton width="180px" height={34} /> : !balances ? 'Unavailable' : <Amount atoms={totalPftAtoms} unit="PFT" />}
          </div>
        </div>
        {children}
      </div>
      {waiting ? (
        <Notice tone="info" role="status">
          {status?.action || 'Unwrap'} confirmed. Updating both balances. No need to submit again.
        </Notice>
      ) : <div className="l1-fastpay-split">
        <div className="l1-eyebrow">Balance split</div>
        {totalPftAtoms > 0n && <div className="l1-balance-track" aria-hidden="true">
          <div style={{ width: fastpayShare + '%' }} />
        </div>}
        <div className="l1-fastpay-lane">
          <span className="l1-muted l1-small">FastPay</span>
          <strong data-testid="l1-fastpay-pft">{loading ? <Skeleton width="90px" height={18} /> : !balances ? '—' : <Amount atoms={fastpayAtoms} unit="PFT" />}</strong>
          <small className="l1-muted">Instant payments</small>
          <div className="l1-fastpay-actions">
            <button type="button" className="l1-btn is-primary" disabled={busy || !ready || !wrapMax}
              aria-expanded={wrap} aria-controls={wrap ? formId : undefined} onClick={() => openMode('wrap')}>
              Add to FastPay
            </button>
            <button type="button" className="l1-link" disabled={busy || !ready || !fastpayAtoms}
              aria-expanded={mode === 'unwrap'} aria-controls={mode === 'unwrap' ? formId : undefined} onClick={() => openMode('unwrap')}>
              Unwrap to L1
            </button>
          </div>
          {ready && !mode && <small className="l1-funding-hint">
            {wrapMax > 0n ? 'Wrap PFT from your L1 balance.' : 'You need more than ' + amount(fee) + ' PFT on L1 to wrap.'}
          </small>}
        </div>
        <div className="l1-fastpay-lane">
          <span className="l1-muted l1-small">L1 Consensus</span>
          <strong data-testid="l1-consensus-pft">{loading ? <Skeleton width="90px" height={18} /> : !balances ? '—' : <Amount atoms={consensusAtoms} unit="PFT" />}</strong>
          <small className="l1-muted">Transfers and network fees</small>
        </div>
        {mode && (
          <form id={formId} className="l1-fastpay-form" onSubmit={submitAction}>
            <label className="l1-field">
              <span>{wrap ? 'Wrap PFT from L1 into FastPay' : 'Unwrap PFT from FastPay to L1'}</span>
              <span className="l1-input-wrap">
                <input key={mode} ref={inputRef} aria-label={wrap ? 'Wrap amount PFT' : 'Unwrap amount PFT'}
                  aria-describedby={formId + '-details'} aria-invalid={Boolean(inputError)}
                  inputMode="decimal" placeholder="0.00" value={inputAmount} disabled={busy}
                  onChange={e => setInputAmount(e.target.value)} />
                <span className="l1-input-suffix">
                  <button type="button" className="l1-max" disabled={busy} onClick={fillMax}>MAX</button>
                  PFT
                </span>
              </span>
            </label>
            <div id={formId + '-details'} className="l1-funding-details" aria-live="polite">
              <div><span>{wrap ? 'Network fee' : 'Estimated network fee'}</span><span>{amount(wrap ? fee : unwrapFee)} PFT</span></div>
              {inputError ? <p className="l1-field-hint is-danger">{inputError}</p> : wrap && (
                atoms ? <>
                  <div><span>FastPay after</span><strong>{amount(fastpayAtoms + BigInt(atoms))} PFT</strong></div>
                  <div><span>L1 remaining</span><strong>{amount(wrapMax - BigInt(atoms))} PFT</strong></div>
                  {BigInt(atoms) === wrapMax && <p>MAX leaves no L1 PFT for future network fees.</p>}
                </> : <div><span>Available to wrap</span><strong>{amount(wrapMax)} PFT</strong></div>
              )}
            </div>
            <div className="l1-row">
              <button type="submit" className="l1-btn is-primary" disabled={busy || !ready || !atoms || Boolean(inputError)}>
                {busy && <Spinner size={14} />}
                {wrap ? 'Confirm wrap' : 'Confirm unwrap'}
              </button>
              <button type="button" className="l1-btn is-ghost" disabled={busy} onClick={() => openMode(mode)}>Cancel</button>
            </div>
          </form>
        )}
        {objectCount >= 2 && !mode && (
          <div className="l1-fastpay-merge">
            <span>{objectCount} FastPay objects · Estimated merge fee {amount(mergeFee)} PFT</span>
            <button type="button" className="l1-link" disabled={busy || !ready} onClick={handleMerge}>
              {busy && <Spinner size={14} />} Merge
            </button>
          </div>
        )}
      </div>}

      {!waiting && !mode && needsMerge && (
        <Notice tone="warning" title="FastPay objects are fragmented">
          You hold {objectCount} owned objects (transfers use up to {FASTPAY_MAX_INPUTS} inputs). Merge consolidates up to {FASTPAY_MAX_INPUTS} objects at a time.
        </Notice>
      )}

      {!waiting && status && <Notice tone={status.tone} role={status.tone === 'danger' ? 'alert' : 'status'}>{status.text}</Notice>}
    </div>
  );
}
