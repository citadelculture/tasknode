import { useEffect, useState } from 'react';
import { ArrowDownToLine, ArrowUpRight, CircleCheck, TriangleAlert, Zap } from 'lucide-react';
import { pftInputAtoms } from './lib/tx-builder.js';
import { OWNED_DEPOSIT_DEFAULT_FEE_ATOMS, estimateFastPayFeeAtoms } from './lib/fastpay.js';
import { isValidAddress } from './lib/utils.js';
import { rpcResult } from './lib/rpc-client.js';
import { Amount, Badge, Card, CardHead, Details, Empty, IdChip, Mono, Notice, Spinner } from './ui.jsx';

const ESTIMATED_FASTPAY_FEE = estimateFastPayFeeAtoms({ inputs: 1, outputs: 2 });

export default function Send({ client }) {
  const [to, setTo] = useState(''); const [amount, setAmount] = useState('');
  const [memoHex, setMemoHex] = useState('');
  const [review, setReview] = useState(null); const [busy, setBusy] = useState(false);
  const [wrapping, setWrapping] = useState(false);
  const [error, setError] = useState(''); const [result, setResult] = useState(null);
  const [available, setAvailable] = useState(null);
  const [fastpayAvailable, setFastpayAvailable] = useState(0n);
  const [laneOverride, setLaneOverride] = useState(''); // '' (auto) | 'fastpay' | 'consensus'
  // '' sends PFT; otherwise the asset id of a held PFUSDC line.
  const [assetId, setAssetId] = useState(''); const [lines, setLines] = useState([]);
  const line = lines.find(item => item.asset_id === assetId) || null;
  const unit = line ? 'PFUSDC' : 'PFT';

  async function loadBalances() {
    const value = await client.getBalances();
    setAvailable((value.pft?.account || value.pft)?.balance ?? null);
    setFastpayAvailable(BigInt(value.fastpayAtoms ?? 0n));
    const held = Array.isArray(value.assets) ? value.assets : value.assets?.assets || value.assets?.lines || [];
    // Bridged PFUSDC is held as a series line (it names its family) and is listed first.
    setLines(held.filter(item => (item.code || item.asset_code) === 'PFUSDC' && /^[0-9a-f]{96}$/.test(item.asset_id || '') && /^pf(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(item.issuer || '') && BigInt(item.balance ?? 0) > 0n && item.frozen !== true)
      .sort((x, y) => Number(Boolean(y.asset_family_id)) - Number(Boolean(x.asset_family_id))));
  }

  useEffect(() => {
    if (!client.unlocked) return undefined;
    let active = true, timer;
    const load = (attempt = 0) => loadBalances().catch(() => {
      if (active && attempt < 5) timer = setTimeout(() => load(attempt + 1), 1500);
    });
    void load();
    return () => { active = false; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, result]);

  let parsedAtoms = 0n;
  try { if (amount.trim()) parsedAtoms = BigInt(pftInputAtoms(amount.trim())); } catch { parsedAtoms = 0n; }
  const consensusAtoms = BigInt(available ?? 0);
  const fastpayCovers = fastpayAvailable > 0n && (parsedAtoms === 0n || fastpayAvailable >= parsedAtoms + ESTIMATED_FASTPAY_FEE);
  const lane = line ? 'consensus' : (laneOverride || (fastpayCovers ? 'fastpay' : 'consensus'));
  const fastpayShortfall = parsedAtoms > 0n
    ? (parsedAtoms + ESTIMATED_FASTPAY_FEE > fastpayAvailable ? parsedAtoms + ESTIMATED_FASTPAY_FEE - fastpayAvailable : 0n)
    : (fastpayAvailable === 0n && consensusAtoms > OWNED_DEPOSIT_DEFAULT_FEE_ATOMS ? 1_000_000n : 0n);
  const canQuickWrap = !line && fastpayShortfall > 0n && consensusAtoms >= fastpayShortfall + OWNED_DEPOSIT_DEFAULT_FEE_ATOMS && typeof client.wrapToFastPay === 'function';

  async function quickWrapFromL1() {
    if (wrapping || busy || !canQuickWrap) return;
    setWrapping(true); setError('');
    try {
      await client.wrapToFastPay(fastpayShortfall);
      await loadBalances();
      setLaneOverride('fastpay');
    } catch (failure) {
      setError(failure.message);
    } finally {
      setWrapping(false);
    }
  }

  async function quote() {
    setBusy(true); setError(''); setResult(null); setReview(null);
    try {
      const atoms = pftInputAtoms(amount.trim()), recipient = to.trim();
      if (!isValidAddress(recipient)) throw new Error('Enter a valid pf recipient');
      if (line) {
        if (BigInt(atoms) > BigInt(line.balance)) throw new Error('That is more PFUSDC than this wallet holds');
        const intent = { kind: 'asset', to: recipient, amount: atoms, unit: 'PFUSDC', operation: { operation: 'issued_payment', from: client.address, to: recipient, issuer: line.issuer, asset_id: line.asset_id, amount: Number(atoms) } };
        setReview({ intent, quote: await client.quote(intent) });
        return;
      }
      if (lane === 'fastpay') {
        const intent = { kind: 'fastpay', to: recipient, amount: atoms, unit: 'PFT', memo: memoHex.trim() || null };
        const quote = await client.quoteFastPay({ to: recipient, amountAtoms: atoms, memo: intent.memo });
        setReview({ intent, quote });
        return;
      }
      const intent = { kind: 'transfer', to: recipient, amount: atoms };
      setReview({ intent, quote: await client.quote(intent) });
    }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  async function send() {
    if (!review || busy) return;
    setBusy(true); setError('');
    const approved = review; setReview(null);
    try {
      if (approved.intent.kind === 'fastpay') {
        const res = await client.sendFastPay({
          to: approved.intent.to,
          amountAtoms: approved.intent.amount,
          maxFeeAtoms: approved.quote.minimum_fee,
          memo: approved.intent.memo ? { ptrV5DataHex: approved.intent.memo } : null,
        });
        setResult({
          txId: res.txId,
          lane: 'fastpay',
          unit: 'PFT',
          amount: approved.intent.amount,
          fee: String(res.feeAtoms),
          votesCount: res.votes?.length || 0,
          senderDelta: String(-BigInt(approved.intent.amount) - BigInt(res.feeAtoms)),
          receiverDelta: approved.intent.amount,
        });
        return;
      }
      if (approved.intent.kind === 'asset') {
        const id = approved.intent.operation.asset_id;
        const heldBy = async account => { const rows = rpcResult(await client.call('account_assets', { account, asset_id: id, limit: 10 }))?.assets || []; return BigInt(rows.find(row => row.asset_id === id)?.balance ?? 0); };
        const mine = await heldBy(client.address), theirs = await heldBy(approved.intent.to);
        const receipt = await client.submit(await client.sign(approved.intent, approved.quote));
        setResult({ ...receipt, pendingBalances: true, unit: 'PFUSDC' });
        setResult({ ...receipt, unit: 'PFUSDC', senderDelta: String(await heldBy(client.address) - mine), receiverDelta: String(await heldBy(approved.intent.to) - theirs), amount: approved.intent.amount, fee: '0' });
        return;
      }
      const before = await client.getBalances();
      const receiverBefore = rpcResult(await client.call('account', { address: approved.intent.to }));
      const signed = await client.sign(approved.intent, approved.quote);
      const receipt = await client.submit(signed);
      setResult({ ...receipt, pendingBalances: true });
      const after = await client.getBalances();
      const receiverAfter = rpcResult(await client.call('account', { address: approved.intent.to }));
      const balance = value => BigInt((value.account || value).balance);
      setResult({ ...receipt, senderDelta: String(balance(after.pft) - balance(before.pft)), receiverDelta: String(balance(receiverAfter) - balance(receiverBefore)), amount: approved.intent.amount, fee: String(approved.quote.minimum_fee) });
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  if (!client.unlocked) return <p>Unlock your L1 wallet to send.</p>;
  const recipientLooksWrong = to.trim() && !isValidAddress(to.trim());
  const matched = result && !result.pendingBalances && result.receiverDelta === result.amount && result.senderDelta === String(-BigInt(result.amount) - BigInt(result.fee));
  return <div className="l1-view l1-split is-even">
    <Card className="l1-ticket">
      <CardHead eyebrow="Transfer" title={`Send ${unit}`}>
        {!line && <Badge tone={lane === 'fastpay' ? 'accent' : 'neutral'}>{lane === 'fastpay' ? 'FastPay · sub-second' : 'L1 Consensus'}</Badge>}
      </CardHead>
      <form style={{ display: 'grid', gap: 14 }} onSubmit={event => { event.preventDefault(); if (!busy) void quote(); }}>
        <label className="l1-field"><span>Asset</span><select aria-label="Asset to send" value={assetId} disabled={busy} onChange={e => { setAssetId(e.target.value); setReview(null); }}>
          <option value="">PFT</option>{lines.map(item => <option key={item.asset_id} value={item.asset_id}>PFUSDC{lines.length > 1 ? ` · ${item.asset_id.slice(0, 6)}` : ''}</option>)}</select>
          {lines.length === 0 && <span className="l1-field-hint"><span>PFUSDC appears here once this wallet's balance has loaded and holds some.</span></span>}</label>
        {!line && <div className="l1-field">
          <span className="l1-field-label">Payment lane</span>
          <div className="l1-seg" role="radiogroup" aria-label="Payment lane">
            <label><input type="radio" name="pft-lane" value="fastpay" checked={lane === 'fastpay'} disabled={busy} onChange={() => { setLaneOverride('fastpay'); setReview(null); }} /><span><Zap size={13} aria-hidden /> FastPay (sub-second)</span></label>
            <label><input type="radio" name="pft-lane" value="consensus" checked={lane === 'consensus'} disabled={busy} onChange={() => { setLaneOverride('consensus'); setReview(null); }} /><span>L1 Consensus</span></label>
          </div>
          <span className="l1-field-hint">
            <span>FastPay <Amount atoms={fastpayAvailable} unit="PFT" /></span>
            <span>L1 <Amount atoms={consensusAtoms} unit="PFT" /></span>
          </span>
        </div>}
        {!line && lane === 'fastpay' && fastpayShortfall > 0n && <Notice tone="info" title="FastPay balance is low" action={canQuickWrap ? <button type="button" className="l1-btn is-sm is-accent" disabled={wrapping || busy} onClick={quickWrapFromL1}>{wrapping ? <Spinner size={13} /> : <ArrowDownToLine size={13} aria-hidden />}Wrap from L1</button> : null}>
          {canQuickWrap ? <>Wrap <Amount atoms={fastpayShortfall} unit="PFT" /> from your L1 Consensus balance for instant delivery, or switch to L1 Consensus.</> : 'Switch to L1 Consensus or wrap PFT into FastPay first.'}
        </Notice>}
        <label className="l1-field"><span>Recipient</span><input aria-label="Recipient pf address" placeholder="pf…" spellCheck={false} autoComplete="off" className="l1-mono-input" value={to} disabled={busy} onChange={e => { setTo(e.target.value); setReview(null); }} />
          {recipientLooksWrong && <span className="l1-field-hint is-danger">A Post Fiat address starts with pf followed by 64 hex characters (or 40 for legacy addresses).</span>}</label>
        <label className="l1-field"><span>Amount</span><span className="l1-input-wrap"><input aria-label={`${unit} amount`} inputMode="decimal" placeholder="0.00" value={amount} disabled={busy} onChange={e => { setAmount(e.target.value); setReview(null); }} /><span className="l1-input-suffix">{unit}</span></span>
          <span className="l1-field-hint"><span>{line ? <>Available <Amount atoms={line.balance} unit="PFUSDC" /></> : lane === 'fastpay' ? <>FastPay available <Amount atoms={fastpayAvailable} unit="PFT" /></> : available != null ? <>Available <Amount atoms={available} unit="PFT" /></> : ''}</span><span>{lane === 'fastpay' ? 'Sub-second quorum finality' : 'Fee quoted before you confirm'}</span></span></label>
        {!line && lane === 'fastpay' && <Details summary="Optional pf.ptr v5 memo">
          <label className="l1-field"><span>Memo hex (up to 256 bytes)</span><input aria-label="FastPay memo hex" placeholder="0a2401551220…" spellCheck={false} autoComplete="off" className="l1-mono-input" value={memoHex} disabled={busy} onChange={e => { setMemoHex(e.target.value); setReview(null); }} /></label>
        </Details>}
        <button type="submit" className="l1-btn is-primary is-lg is-block" disabled={busy || wrapping}>Review transfer</button>
      </form>
      {error && <div style={{ marginTop: 14 }}><Notice tone="danger" role="alert">{error}</Notice></div>}
    </Card>
    <div className="l1-stack">
      {!review && !result && !busy && <Card><Empty icon={ArrowUpRight} title="Review before anything is signed">Enter a recipient and amount. You will see the lane, network fee, and total before confirming.</Empty></Card>}
      {busy && !result && <Card><p className="l1-status-line" role="status"><Spinner />Waiting for wallet operation…</p></Card>}
      {review && <Card className="l1-review" aria-label="Review transfer">
        <CardHead eyebrow={review.intent.kind === 'fastpay' ? 'FastPay · sub-second' : `Send ${review.intent.unit || 'PFT'}`} title="Review and confirm"><button type="button" className="l1-btn is-sm is-ghost" onClick={() => setReview(null)} disabled={busy}>Discard</button></CardHead>
        <dl className="l1-summary">
          <div><dt>Lane</dt><dd>{review.intent.kind === 'fastpay' ? `FastPay (${review.quote.quorum} votes)` : 'L1 Consensus'}</dd></div>
          <div><dt>To</dt><dd><Mono value={review.intent.to} head={8} tail={6} /></dd></div>
          <div><dt>Amount</dt><dd><Amount atoms={review.intent.amount} unit={review.intent.unit || 'PFT'} /></dd></div>
          <div><dt>Network fee</dt><dd><Amount atoms={review.quote.minimum_fee} unit="PFT" /></dd></div>
          {review.intent.kind !== 'asset' && <div className="is-total"><dt>Total from your balance</dt><dd><Amount atoms={BigInt(review.intent.amount) + BigInt(review.quote.minimum_fee)} unit="PFT" /></dd></div>}
        </dl>
        <button type="button" className="l1-btn is-primary is-lg is-block" disabled={busy} onClick={send}>Confirm and send {review.intent.unit || 'PFT'}</button>
      </Card>}
      {result && <Card className="l1-review" aria-label="Transfer result"><div className="l1-outcome">
        <div className="l1-outcome-head">
          <span className={`l1-outcome-icon ${result.pendingBalances || !matched ? 'is-warning' : ''}`}>{result.pendingBalances ? <Spinner size={22} /> : matched ? <CircleCheck size={22} aria-hidden /> : <TriangleAlert size={22} aria-hidden />}</span>
          <div><h4>{result.pendingBalances ? 'Accepted — checking balances' : result.lane === 'fastpay' ? 'Sent via FastPay' : 'Sent'}</h4><p>{result.lane === 'fastpay' ? `Finalized by ${result.votesCount} validator votes.` : 'Accepted execution receipt from the chain.'}</p></div>
        </div>
        {result.pendingBalances ? <p className="l1-muted">Receipt accepted; balance changes still unverified.</p> : <>
          <div className="l1-deltas">
            <div className="l1-delta is-down"><small>Your balance</small><span><Amount atoms={result.senderDelta} unit={result.unit || 'PFT'} sign /></span></div>
            <div className="l1-delta is-up"><small>Recipient balance</small><span><Amount atoms={result.receiverDelta} unit={result.unit || 'PFT'} sign /></span></div>
          </div>
          <Notice tone={matched ? 'success' : 'warning'}>{matched ? (result.lane === 'fastpay' ? 'FastPay certificate finalized and applied.' : result.unit ? 'Both balance changes match the payment.' : 'Both balance changes match the payment and fee.') : 'Balance changes differ from the expected payment; inspect activity.'}</Notice>
        </>}
        <div className="l1-row"><span className="l1-muted l1-small">{result.lane === 'fastpay' ? 'Certificate' : 'Receipt'}</span><IdChip value={result.txId} label="transaction id" /></div>
      </div></Card>}
    </div>
  </div>;
}
