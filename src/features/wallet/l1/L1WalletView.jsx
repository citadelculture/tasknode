import { useGallery } from "./gallery/useGallery.js";
import Profile, { useProfileLocation } from './profile/index.jsx';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, ChartCandlestick, Download, FileKey, HandCoins, History, House, Landmark, LayoutGrid, Lock } from "lucide-react";
// Secondary views load on first use so the wallet shell stays small.
const Bridge = lazy(() => import("./bridge/index.jsx"));
const Market = lazy(() => import("./market/index.jsx"));
const Gallery = lazy(() => import("./gallery/index.jsx"));
const Redeem = lazy(() => import("./redeem/index.jsx"));
const Send = lazy(() => import("./Send.jsx"));
import { L1WalletContext } from "./client.jsx";
import { L1WalletCore } from "./core.js";
import { CHAIN_ID } from "./lib/utils.js";
import WalletHome from "./WalletHome.jsx";
import Experimental from "./Experimental.jsx";
import Activity from "./Activity.jsx";
import { Badge, Card, IdChip, Notice, Spinner, ViewHeader } from "./ui.jsx";
// View ids stay the original tab names; onNavigate("bridge" | "Market" | ...) keeps working.
const tabs = { Home: WalletHome, Send, Activity, Bridge, Gallery, Market, Redeem };
const VIEWS = [
  { id: "Home", label: "Home", icon: House },
  { id: "Bridge", label: "Deposit & withdraw", icon: ArrowDownToLine, title: "Deposit and withdraw", subtitle: "Bring USDC in from Ethereum or Solana, or send it back out. One PFUSDC is one USDC." },
  { id: "Gallery", label: "NAVCoins", icon: LayoutGrid },
  { id: "Market", label: "Market", icon: ChartCandlestick, title: "Market", subtitle: "Choose a NAVCoin to see its market and available actions." },
  { id: "Redeem", label: "Cash in", icon: HandCoins, title: "Cash in at NAV", subtitle: symbol => `Review ${symbol} cash-in availability and NAV terms.` },
  { id: "Send", label: "Send", icon: ArrowUpRight, title: "Send", subtitle: "Send PFT or PFUSDC to another Post Fiat address." },
  { id: "Activity", label: "Activity", icon: History, title: "Activity", subtitle: "Transactions signed by this wallet and payments it received." },
];
const ISSUER = { id: "Issuer", label: "Issuer desk", icon: Landmark, title: "Issuer desk", subtitle: symbol => `Operator controls for the ${symbol} issuer.` };

function WalletMenu({ onBackup, onLock, onOpenLegacyWallet }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null), trigger = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const outside = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    const escape = event => { if (event.key === "Escape") { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <div className="l1-menu" ref={root}>
    <button ref={trigger} type="button" className="l1-btn is-sm" aria-haspopup="true" aria-expanded={open} aria-label="Wallet menu" onClick={() => setOpen(value => !value)}>Wallet tools</button>
    {open && <div className="l1-menu-pop">
      <button type="button" onClick={() => { setOpen(false); onBackup(); }}><Download size={16} aria-hidden />Download encrypted backup</button>
      <p className="l1-menu-note">The file is encrypted with your passphrase. Keep both; neither is stored by Task Node.</p>
      {onOpenLegacyWallet && <>
        <hr />
        <button type="button" onClick={() => { setOpen(false); onOpenLegacyWallet(); }}><History size={16} aria-hidden />Legacy wallet (r…)</button>
      </>}
      <hr />
      <button type="button" onClick={() => { setOpen(false); onLock(); }}><Lock size={16} aria-hidden />Lock L1 wallet</button>
    </div>}
  </div>;
}

function Gate({ exists, busy, passphrase, setPassphrase, seed, setSeed, openWallet, restoreBackup }) {
  return <>
    <Card className="l1-gate">
      <form className="l1-gate-form" onSubmit={event => { event.preventDefault(); if (!busy && passphrase) openWallet(!exists && Boolean(seed.trim())); }}>
        <h2>{exists ? "Unlock your wallet" : "Create your wallet"}</h2>
        <p>{exists ? "Enter the passphrase that encrypts this wallet on this device." : "Choose a passphrase. It encrypts your wallet on this device and protects your backup file."}</p>
        <label className="l1-field"><span>Wallet passphrase</span><input aria-label="Wallet passphrase" type="password" autoComplete={exists ? "current-password" : "new-password"} value={passphrase} onChange={e => setPassphrase(e.target.value)} /></label>
        <button type="button" className="l1-btn is-primary is-lg is-block" disabled={busy || !passphrase || (!exists && Boolean(seed.trim()))} onClick={() => openWallet(false)}>{exists ? "Unlock L1 wallet" : "Create L1 wallet"}</button>
        {!exists && <div className="l1-restore">
          <div className="l1-or">or restore</div>
          <div className="l1-restore-row">
            <label className="l1-field"><span>Recovery seed</span><input aria-label="Recovery seed" type="password" autoComplete="off" value={seed} onChange={e => setSeed(e.target.value)} /></label>
            <button type="button" className="l1-btn" style={{ minHeight: 46 }} disabled={busy || !seed.trim() || !passphrase} onClick={() => openWallet(true)}>Import recovery seed</button>
          </div>
          <label className="l1-file"><FileKey size={18} aria-hidden /><span>Encrypted backup<small>{passphrase ? "Choose the .json backup file to restore." : "Enter the backup passphrase above first."}</small></span><input aria-label="Encrypted backup" type="file" accept=".json,application/json" disabled={busy || !passphrase} onChange={restoreBackup} /></label>
        </div>}
      </form>
    </Card>
  </>;
}

export default function L1WalletView({ accountId, isAccountCurrent, onOpenLegacyWallet = null, onL1WalletLinked = null }) {
  const profileRoute = useProfileLocation();
  const [tab, setTab] = useState("Home");
  const [selectedCoin, setSelectedCoin] = useState(null);
  const [selectedAssetId, setSelectedAssetId] = useState(null);
  const onNavigate = useCallback((tabId, coin = null) => {
    const name = Object.keys(tabs).find(candidate => candidate.toLowerCase() === String(tabId).toLowerCase());
    if (!name) return false;
    if (name === 'Gallery') setSelectedCoin(typeof coin === 'string' ? coin : coin?.slug || null);
    if (coin?.asset_id) setSelectedAssetId(coin.asset_id);
    setTab(name); return true;
  }, []);
  const currentCheck = useRef(isAccountCurrent);
  currentCheck.current = isAccountCurrent;
  const core = useMemo(() => accountId ? new L1WalletCore(accountId, () => currentCheck.current?.() !== false) : null, [accountId]);
  const [address, setAddress] = useState(null);
  const [exists, setExists] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [seed, setSeed] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [backupDue, setBackupDue] = useState(false);
  useEffect(() => {
    let active = true;
    core?.status().then(value => { if (active) setExists(Boolean(value)); }).catch(() => {});
    return () => { active = false; core?.dispose(); };
  }, [core]);
  useEffect(() => {
    if (!address) return undefined;
    const lock = () => { core.lock(); setAddress(null); setPassphrase(""); };
    let timer = setTimeout(lock, 15 * 60 * 1000);
    const activity = () => { clearTimeout(timer); timer = setTimeout(lock, 15 * 60 * 1000); };
    window.addEventListener("pagehide", lock);
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    return () => { clearTimeout(timer); window.removeEventListener("pagehide", lock); window.removeEventListener("pointerdown", activity); window.removeEventListener("keydown", activity); };
  }, [core, address]);
  async function openWallet(importSeed = false) {
    setBusy(true); setError("");
    const creating = !exists;
    try { setAddress(await (exists ? core.unlock(passphrase) : core.create(passphrase, importSeed ? seed.trim().toLowerCase() : null))); setExists(true); setPassphrase(""); setSeed(""); setBackupDue(creating); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }
  async function restoreBackup(event) {
    const file = event.target.files?.[0]; if (!file) return;
    setBusy(true); setError("");
    try {
      if (file.size > 65536) throw new Error("Backup file is too large");
      setAddress(await core.importBackup(JSON.parse(await file.text()), passphrase));
      setExists(true); setPassphrase(""); setSeed("");
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); event.target.value = ""; }
  }
  async function downloadBackup() {
    try {
      const data = await core.exportBackup();
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = `l1-${data.metadata.address}-encrypted.json`; anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setBackupDue(false);
    } catch (failure) { setError(failure.message); }
  }
  const client = useMemo(() => ({
    accountId,
    address,
    unlocked: Boolean(address),
    chainId: CHAIN_ID,
    getBalances: () => core.getBalances(),
    getFastPayBalance: () => core.getFastPayBalance(),
    ensureEverydayAppointed: () => core.ensureEverydayAppointed(),
    linkL1WalletToAccount: opts => core.linkL1WalletToAccount(opts),
    wrapToFastPay: amountAtoms => core.wrapToFastPay(amountAtoms),
    quoteFastPay: params => core.quoteFastPay(params),
    sendFastPay: params => core.sendFastPay(params),
    pendingFastPayTransfers: () => core.pendingFastPayTransfers(),
    retryFastPayApply: txId => core.retryFastPayApply(txId),
    mergeFastPay: () => core.mergeFastPay(),
    unwrapFromFastPay: (amountAtoms, toAddress) => core.unwrapFromFastPay(amountAtoms, toAddress),
    quote: intent => core.quote(intent),
    sign: (intent, quote) => core.sign(intent, quote),
    submit: (signed, options) => core.submit(signed, options),
    call: (method, params) => core.call(method, params),
    subscribe: handler => core.subscribe(handler),
  }), [accountId, address, core]);
  const gallery = useGallery(client);
  const assetConfig = gallery.coins?.find(coin => coin.asset_id === selectedAssetId) || null;
  const symbol = assetConfig?.symbol || 'NAVCoin';
  if (profileRoute) return <Profile slug={profileRoute.slug || "b24"} epoch={profileRoute.epoch} />;
  if (!accountId) return <div className="route-scroll"><div className="l1w"><Card>
    <ViewHeader eyebrow="Post Fiat L1 · FastPay" title="L1 wallet" subtitle="Sign in to view your available balance in PFT, PFUSDC, and NAVCoins, send FastPay transfers, bridge USDC, and review activity." />
    {onOpenLegacyWallet && <div className="l1-row" style={{ marginTop: 12 }}><button type="button" className="l1-btn is-sm" onClick={onOpenLegacyWallet}><History size={14} aria-hidden />Legacy wallet (r…)</button></div>}
  </Card></div></div>;
  const Tab = tabs[tab];
  const view = tab === ISSUER.id ? ISSUER : VIEWS.find(item => item.id === tab);
  return <L1WalletContext.Provider value={client}><div className="route-scroll"><div className="l1w">
    <header className="l1-head">
      <h1>Wallet</h1>
      <div className="l1-head-side">
        {!address && onOpenLegacyWallet && <button type="button" className="l1-btn is-sm is-ghost" onClick={onOpenLegacyWallet}><History size={14} aria-hidden />Legacy wallet</button>}
        {address && <>
          <span className="l1-network" title="Post Fiat network"><span className="l1-dot" aria-hidden />{client.chainId}</span>
          <IdChip value={address} label="wallet address" testId="l1-address" />
          <WalletMenu onBackup={downloadBackup} onLock={() => { core.lock(); setAddress(null); }} onOpenLegacyWallet={onOpenLegacyWallet} />
        </>}
      </div>
    </header>
    <Experimental />
    {error && <div style={{ marginBottom: 16 }}><Notice tone="danger" role="alert">{error}</Notice></div>}
    {!address ? <Gate {...{ exists, busy, passphrase, setPassphrase, seed, setSeed, openWallet, restoreBackup }} /> : <>
      {backupDue && <div style={{ marginBottom: 18 }}><Notice tone="warning" title="Back up this wallet before adding funds" action={<button type="button" className="l1-btn is-sm" onClick={downloadBackup}><Download size={14} aria-hidden />Back up now</button>}>Download the encrypted backup and keep your passphrase somewhere safe. Without both, a lost browser means lost funds.</Notice></div>}
      <nav aria-label="L1 wallet tabs" className="l1-tabs">
        <div className="l1-tabs-main">{VIEWS.map(item => <button key={item.id} type="button" className="l1-tab" aria-pressed={tab === item.id} onClick={() => onNavigate(item.id)}><item.icon size={16} aria-hidden />{item.label}</button>)}</div>
        {/* Issuer actions live on the CLI; the consumer wallet does not link to the issuer desk. */}
      </nav>
      <div className="l1-enter" key={tab}>
        {view?.title && <ViewHeader eyebrow={view.id === ISSUER.id ? "Operator" : undefined} title={view.title} subtitle={typeof view.subtitle === "function" ? view.subtitle(symbol, assetConfig) : view.subtitle}>{view.id === ISSUER.id && <Badge tone="warning">Issuer only</Badge>}</ViewHeader>}
        {['Market', 'Redeem'].includes(tab) && <label className="l1-field"><span>NAVCoin</span><select aria-label="Select NAVCoin" value={selectedAssetId || ''} onChange={event => setSelectedAssetId(event.target.value || null)}>
          <option value="">Choose a NAVCoin</option>{gallery.coins?.map(coin => <option key={coin.asset_id} value={coin.asset_id}>{coin.name}{coin.retired ? ' · Retired' : ''}</option>)}
        </select></label>}
        {['Market', 'Redeem'].includes(tab) && gallery.error && <Notice title="NAVCoin list could not refresh">Previously loaded coin details are shown. Each transaction checks the chain again before signing.</Notice>}
        {['Market', 'Redeem', 'Issuer'].includes(tab) && (!assetConfig || (tab === 'Market' && !assetConfig.capabilities?.book.available && !assetConfig.capabilities?.create.available) || (tab === 'Redeem' && !assetConfig.capabilities?.cash_in.available)) ? <Card><Notice title={assetConfig ? `${symbol} · View only` : 'Choose a NAVCoin'}>{assetConfig ? (tab === 'Redeem' ? assetConfig.capabilities?.cash_in.reason : assetConfig.capabilities?.book.reason) : 'Pick a coin above or explore the NAVCoin gallery.'}</Notice><button className="l1-link" onClick={() => onNavigate('Gallery', assetConfig)}>View NAVCoin page</button>{gallery.error && <Notice>{gallery.error}</Notice>}</Card> : Tab && <Suspense fallback={<p className="l1-status-line"><Spinner />Loading…</p>}><Tab key={assetConfig?.asset_id || "none"} client={client} gallery={gallery} marketConfig={assetConfig} assetConfig={assetConfig} onNavigate={onNavigate} onL1WalletLinked={onL1WalletLinked} selectedCoin={selectedCoin} onSelectCoin={slug => { setSelectedCoin(slug); const coin = gallery.coins?.find(c => c.slug === slug); if (coin) setSelectedAssetId(coin.asset_id); }} /></Suspense>}
      </div>
    </>}
  </div></div></L1WalletContext.Provider>;
}
