import { registerCustodyMaterial, clearCustodyMaterialRegistry } from './lib/custody-boundary.js';
import { initWasm } from './lib/wasm-loader.js';
import { encryptVault, decryptVault, loadVault, saveVault } from './lib/vault.js';
import { TxBuilder } from './lib/tx-builder.js';
import { RpcClient, isL1TransportError, isL1UnsupportedMethodError, l1ReadRetryDelayMs, rpcResult } from './lib/rpc-client.js';
import { assertL1CallAllowed, L1_SUBMIT_METHODS } from './lib/rpc-methods.js';
import {
  aggregateFastPayBalances,
  executeFastPayMerge,
  executeFastPayTransfer,
  executeUnwrapFromFastPay,
  executeWrapToFastPay,
  fetchOwnedObjects,
  quoteFastPayTransfer,
  retryFastPayApply,
  waitForAccountSync,
} from './lib/fastpay.js';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './lib/utils.js';
import { appointedEverydayKey } from '../../../../shared/l1-everyday-key.js';

const APPOINT_FEE_ATOMS = 1000;
const WALLET_SUBSCRIBE_INTERVAL_MS = 2000;
const WALLET_SUBSCRIBE_TIMEOUT_MS = 15_000;
const WALLET_RECONNECT_INITIAL_MS = 1000;
const WALLET_SUBSCRIBE_RETRY_MS = 2000;
const WALLET_RECONNECT_MAX_MS = 15_000;

async function deriveEverydaySeedFromRoot(rootEntropyHex) {
  const bytes = new TextEncoder().encode(`postfiat.everyday.v1:${CHAIN_ID}:${rootEntropyHex}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function parseSeedMaterial(decrypted) {
  const trimmed = String(decrypted || '').trim();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    if (parsed?.v === 2 && /^[0-9a-f]{64}$/.test(parsed.rootEntropy || '') && /^[0-9a-f]{64}$/.test(parsed.everydaySeed || '')) {
      return { rootEntropy: parsed.rootEntropy, everydaySeed: parsed.everydaySeed };
    }
    throw new Error('Invalid post-quantum wallet vault format');
  }
  if (/^[0-9a-f]{64}$/.test(trimmed)) {
    return { rootEntropy: trimmed, everydaySeed: await deriveEverydaySeedFromRoot(trimmed) };
  }
  throw new Error('Invalid recovery seed (expected 64 lowercase hex characters)');
}

// A controller belongs to exactly one mounted Task Node account and chain. Private
// signing material never enters React props, storage in plaintext, or RPC.
export class L1WalletCore {
  #builder = null;
  #rpc = null;
  #rootBackup = null;
  #rootPublicKeyHex = null;
  #everydayBackup = null;
  #everydayPublicKeyHex = null;
  #xwingKeypair = null;
  #linkingPromise = null;
  #keyEpoch = 0;
  #lastFastPayAtoms = 0n;
  #fastPayReadSeq = 0;
  #fastPayAppliedSeq = 0;
  #pendingBalanceSync = null;
  #balanceSyncEpoch = 0;
  #pendingUnwrap = null;
  #applying = new Map();
  #balanceSyncReleases = new Set();
  #appointing = null;
  #generation = 0;
  #disposed = false;
  constructor(accountId, isCurrent = () => true) {
    if (!accountId) throw new Error('Sign in first');
    this.accountId = accountId;
    this.vaultKey = `${accountId}:${CHAIN_ID}`;
    this.isCurrent = isCurrent;
    this.address = null;
  }
  get unlocked() { return Boolean(this.#rootBackup && this.#everydayBackup) && !this.#disposed && this.isCurrent(); }
  assertCurrent(generation = this.#generation) {
    if (this.#disposed || !this.isCurrent() || generation !== this.#generation) throw new Error('L1 account session changed or locked');
  }
  lock() {
    clearCustodyMaterialRegistry();
    this.#generation += 1;
    this.#rootBackup = null;
    this.#rootPublicKeyHex = null;
    this.#everydayBackup = null;
    this.#everydayPublicKeyHex = null;
    this.#xwingKeypair = null;
    this.#linkingPromise = null;
    this.#keyEpoch = 0;
    this.#lastFastPayAtoms = 0n;
    this.#fastPayReadSeq = 0;
    this.#fastPayAppliedSeq = 0;
    for (const release of this.#balanceSyncReleases) release();
    this.#balanceSyncReleases.clear();
    this.#pendingBalanceSync = null;
    this.#pendingUnwrap = null;
    this.#balanceSyncEpoch += 1;
    this.#appointing = null;
    this.address = null;
    this.#rpc?.close();
    this.#rpc = null;
    this.#builder = null;
  }
  dispose() { this.lock(); this.#disposed = true; }
  async call(method, params = {}, timeoutMs) {
    const generation = this.#generation;
    this.assertCurrent(generation);
    assertL1CallAllowed(method, this.unlocked);
    this.#rpc ||= new RpcClient();
    const effectiveTimeout = timeoutMs ?? (method.startsWith('mempool_submit_') && method.endsWith('_finality') ? 180000 : undefined);
    const started = Date.now(), log = (globalThis.__l1Timings ||= []);
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await this.#rpc.call(
          method,
          params,
          effectiveTimeout,
          () => !this.#disposed && this.isCurrent() && generation === this.#generation,
        );
        break;
      } catch (error) {
        const msg = String(error?.message || error);
        log.push({ method, ms: Date.now() - started, attempt, error: msg.slice(0, 120) }); if (log.length > 80) log.shift();
        const retryDelayMs = l1ReadRetryDelayMs({ method, attempt, error, submitMethods: L1_SUBMIT_METHODS });
        if (retryDelayMs === null) throw error;
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        this.assertCurrent(generation);
      }
    }
    log.push({ method, ms: Date.now() - started }); if (log.length > 80) log.shift();
    this.assertCurrent(generation);
    return result;
  }
  async status() {
    const generation = this.#generation;
    this.assertCurrent(generation);
    const vault = await loadVault(this.vaultKey);
    this.assertCurrent(generation);
    return vault;
  }
  requireUnlocked() { this.assertCurrent(); if (!this.#rootBackup || !this.#everydayBackup || !this.address) throw new Error('Unlock your L1 wallet'); }
  builder() {
    this.requireUnlocked();
    this.#rpc ||= new RpcClient();
    const generation = this.#generation;
    this.#builder ||= new TxBuilder(this.#rpc, () => { this.assertCurrent(generation); this.requireUnlocked(); });
    return this.#builder;
  }
  async getFastPayBalance() {
    this.requireUnlocked();
    const generation = this.#generation;
    const readSeq = ++this.#fastPayReadSeq;
    try {
      const ownedObjects = await fetchOwnedObjects(
        (method, params) => this.call(method, params),
        { address: this.address, ownerPublicKeyHex: this.#everydayPublicKeyHex || '' },
      );
      this.assertCurrent(generation);
      const aggregated = aggregateFastPayBalances({ consensusAtoms: 0n, ownedObjects });
      if (readSeq > this.#fastPayAppliedSeq) {
        this.#fastPayAppliedSeq = readSeq;
        this.#lastFastPayAtoms = aggregated.fastpayAtoms;
      }
      return { ...aggregated, fastpayAvailable: true };
    } catch (error) {
      this.assertCurrent(generation);
      if (
        isL1TransportError(error)
        || this.#lastFastPayAtoms > 0n
        || !isL1UnsupportedMethodError(error)
      ) {
        throw error;
      }
      return { ...aggregateFastPayBalances({ consensusAtoms: 0n, ownedObjects: [] }), fastpayAvailable: false };
    }
  }
  async getBalances() {
    this.requireUnlocked();
    const generation = this.#generation;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      while (this.#pendingBalanceSync) {
        await this.#pendingBalanceSync;
        this.assertCurrent(generation);
      }
      const syncEpoch = this.#balanceSyncEpoch;
      const address = this.address;
      const [pft, assets, fastpay] = await Promise.all([
        this.call('account', { address }),
        this.call('account_lines', { account: address }),
        this.getFastPayBalance(),
      ]);
      this.assertCurrent(generation);
      if (this.#balanceSyncEpoch !== syncEpoch || this.#pendingBalanceSync) continue;
      const pftResult = rpcResult(pft);
      const acct = pftResult?.account || pftResult;
      const epoch = Number(acct?.root_authority?.epoch ?? 0);
      if (epoch >= 1) this.#keyEpoch = epoch;
      // A successful certificate can precede either side of a wallet read.
      // Never publish the debit alone, or count the spent objects twice.
      const pending = this.#pendingUnwrap;
      if (pending) {
        const stillOwned = pending.inputs.some(input => fastpay.ownedObjects.some(
          obj => obj.id === input.id && obj.version === Number(input.version),
        ));
        if (!fastpay.fastpayAvailable || stillOwned || acct?.balance == null || BigInt(acct.balance) < pending.targetBalance) {
          throw Object.assign(new Error('Unwrap confirmed. Waiting for both balances to update.'), { code: 'unwrap_sync_pending' });
        }
        this.#pendingUnwrap = null;
      }
      const aggregated = aggregateFastPayBalances({
        consensusAtoms: acct?.balance ?? 0,
        ownedObjects: fastpay.ownedObjects,
      });
      return {
        address,
        balanceSyncEpoch: syncEpoch,
        pft: pftResult,
        assets: rpcResult(assets),
        ...aggregated,
        fastpayAvailable: fastpay.fastpayAvailable,
      };
    }
    throw new Error('Balance sync still in progress; retry shortly');
  }
  async ensureEverydayAppointed() {
    this.requireUnlocked();
    const generation = this.#generation;
    const acctRes = rpcResult(await this.call('account', { address: this.address }));
    const acct = acctRes?.account || acctRes;
    const currentEpoch = Number(acct?.root_authority?.epoch ?? 0);
    if (currentEpoch >= 1) {
      this.#keyEpoch = currentEpoch;
      return { appointed: true, epoch: currentEpoch };
    }
    if (BigInt(acct?.balance ?? 0) < BigInt(APPOINT_FEE_ATOMS)) {
      return { appointed: false, reason: 'unfunded' };
    }
    if (this.#appointing) return this.#appointing;
    const run = (async () => {
      const wasm = await initWasm();
      this.assertCurrent(generation);
      const signed = wasm.root_wallet_appoint_everyday(
        CHAIN_ID,
        GENESIS_HASH,
        PROTOCOL_VERSION,
        this.#rootBackup,
        this.#everydayBackup,
        BigInt(APPOINT_FEE_ATOMS),
      );
      this.assertCurrent(generation);
      let txId = null;
      try {
        const submitRes = rpcResult(await this.#rpc.call(
          'mempool_submit_signed_asset_transaction_finality',
          { signed_asset_transaction_json: JSON.stringify(signed) },
          180000,
        ));
        txId = submitRes?.tx_id || null;
      } catch (err) {
        if (!/timeout|finality/i.test(String(err?.message || ''))) throw err;
      }
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        this.assertCurrent(generation);
        try {
          const checkRes = rpcResult(await this.call('account', { address: this.address }));
          const checkAcct = checkRes?.account || checkRes;
          const ep = Number(checkAcct?.root_authority?.epoch ?? 0);
          if (ep >= 1) {
            this.#keyEpoch = ep;
            return { appointed: true, epoch: ep, txId };
          }
        } catch {
          // Transient RPC read error; keep polling until deadline.
        }
        await new Promise(resolve => setTimeout(resolve, 4000));
      }
      throw new Error('Everyday key appointment submitted; waiting for finality. Refresh shortly.');
    })().finally(() => {
      if (this.#appointing === run) this.#appointing = null;
    });
    this.#appointing = run;
    return run;
  }
  async linkL1WalletToAccount({ force = false, observedKeyEpoch = 0, fetchImpl = globalThis.fetch } = {}) {
    this.requireUnlocked();
    const generation = this.#generation;
    if (this.#linkingPromise && !force) return this.#linkingPromise;
    const run = (async () => {
      const { reconcileAndLinkOptionDAccount } = await import('./lib/account-link.js');
      this.assertCurrent(generation);
      return reconcileAndLinkOptionDAccount({
        accountId: this.accountId, l1Address: this.address, chainId: CHAIN_ID, observedKeyEpoch,
        everydayBackupJson: this.#everydayBackup, everydayPublicKeyHex: this.#everydayPublicKeyHex,
        rootPublicKeyHex: this.#rootPublicKeyHex || '', force, fetchImpl, rpcResult,
        callRpc: (m, p) => this.call(m, p),
        assertCurrent: () => this.assertCurrent(generation),
        onKeyEpoch: ep => { this.assertCurrent(generation); this.#keyEpoch = ep; },
        onXWingKeypair: kp => { this.assertCurrent(generation); this.#xwingKeypair = kp; },
      });
    })().finally(() => { if (this.#linkingPromise === run) this.#linkingPromise = null; });
    this.#linkingPromise = run;
    return run;
  }
  // Seals the context document for the new chain with this wallet's everyday key, for this wallet and Task Node.
  async sealContextDocument({ contextDocument, contextId = '', tasknodeXWingPublicKeyHex, tasknodeAccount = '' } = {}) {
    this.requireUnlocked();
    const generation = this.#generation;
    // Read only: publishing never appoints a key. A wallet that is not activated is sent to the Wallet tab.
    const account = rpcResult(await this.call('account', { address: this.address }));
    this.assertCurrent(generation);
    const record = account?.account || account;
    const epoch = Number(record?.root_authority?.epoch ?? 0);
    if (!(epoch >= 1)) throw new Error('Activate your L1 wallet in the Wallet tab before publishing context.');
    if (appointedEverydayKey(record) !== this.#everydayPublicKeyHex) {
      throw new Error('On-chain everyday key does not match this unlocked browser wallet');
    }
    this.#keyEpoch = epoch;
    const { sealContextDocumentBrowser } = await import('./lib/context-seal.js');
    this.assertCurrent(generation);
    const sealed = await sealContextDocumentBrowser({
      everydayBackupJson: this.#everydayBackup, expectedEverydayPublicKeyHex: this.#everydayPublicKeyHex,
      l1Address: this.address, chainId: CHAIN_ID, keyEpoch: this.#keyEpoch,
      contextDocument, contextId, tasknodeXWingPublicKeyHex, tasknodeAccount,
    });
    this.assertCurrent(generation);
    return sealed;
  }
  get xwingPublicKeyHex() { return this.#xwingKeypair?.publicKeyHex || ''; }
  get xwingKeyId() { return this.#xwingKeypair?.keyIdHex || ''; }
  quote(intent) { return this.builder().quote(intent, this.address); }
  async sign(intent, quote) {
    const generation = this.#generation;
    if (this.#keyEpoch < 1) {
      const appointed = await this.ensureEverydayAppointed();
      if (!appointed.appointed) {
        throw new Error('Starter PFT is still arriving to activate your post-quantum everyday key. Please wait a moment and try again.');
      }
    }
    const builder = this.builder();
    const wasm = await initWasm();
    this.assertCurrent(generation);
    return builder.sign(intent, quote, this.address, { everydayBackup: this.#everydayBackup, keyEpoch: this.#keyEpoch }, wasm);
  }
  submit(handle, options) { return this.builder().submit(handle, options); }
  async #prepareEverydayContext() {
    this.requireUnlocked();
    const generation = this.#generation;
    if (this.#keyEpoch < 1) {
      const appointed = await this.ensureEverydayAppointed();
      if (!appointed.appointed) {
        throw new Error('Starter PFT is still arriving to activate your post-quantum everyday key. Please wait a moment and try again.');
      }
    }
    const wasm = await initWasm();
    this.assertCurrent(generation);
    return {
      generation,
      wasm,
      call: (method, params, timeoutMs) => {
        this.assertCurrent(generation);
        return this.call(method, params, timeoutMs);
      },
      address: this.address,
      ownerPublicKeyHex: this.#everydayPublicKeyHex,
      everydayBackup: this.#everydayBackup,
      keyEpoch: this.#keyEpoch,
      assertCurrent: () => this.assertCurrent(generation),
    };
  }
  #beginBalanceSync() {
    this.#balanceSyncEpoch += 1;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const prev = this.#pendingBalanceSync;
    const tracked = prev ? Promise.all([prev, gate]).then(() => {}) : gate;
    this.#pendingBalanceSync = tracked;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      this.#balanceSyncReleases.delete(finish);
      release();
      if (this.#pendingBalanceSync === tracked) this.#pendingBalanceSync = null;
    };
    this.#balanceSyncReleases.add(finish);
    return finish;
  }
  async wrapToFastPay(amountAtoms) {
    const ctx = await this.#prepareEverydayContext();
    const finishSync = this.#beginBalanceSync();
    try {
      const result = await executeWrapToFastPay({ ...ctx, amountAtoms });
      this.assertCurrent(ctx.generation);
      let accountSynced = true;
      if (Number.isSafeInteger(result?.sequence) && result.sequence >= 1) {
        accountSynced = await waitForAccountSync({
          call: ctx.call,
          address: ctx.address,
          predicate: account => Number(account?.sequence ?? 0) >= result.sequence,
          timeoutMs: 6_000,
          intervalMs: 500,
          assertCurrent: () => this.assertCurrent(ctx.generation),
        });
      }
      this.assertCurrent(ctx.generation);
      return { ...result, accountSynced, balanceSyncEpoch: this.#balanceSyncEpoch };
    } finally {
      finishSync();
    }
  }
  // `toSelf` pays this wallet's own everyday key: the recipient key is the one held here, not one read from the chain.
  async quoteFastPay({ to, amountAtoms, memo = null, toSelf = false }) {
    this.requireUnlocked();
    const generation = this.#generation;
    const call = (method, params) => this.call(method, params);
    const ownerPublicKeyHex = this.#everydayPublicKeyHex;
    const ownedObjects = await fetchOwnedObjects(call, { address: this.address, ownerPublicKeyHex });
    this.assertCurrent(generation);
    const quote = await quoteFastPayTransfer({
      call, ownerPublicKeyHex, recipientAddress: toSelf ? this.address : to, recipientPubkeyHex: toSelf ? ownerPublicKeyHex : '',
      amountAtoms, ownedObjects, memo, keyEpoch: this.#keyEpoch || 1,
    });
    this.assertCurrent(generation);
    return quote;
  }
  async sendFastPay({ to = '', recipientPubkeyHex = '', amountAtoms, memo = null, maxFeeAtoms = null, toSelf = false }) {
    const ctx = await this.#prepareEverydayContext();
    if (toSelf) { to = ctx.address; recipientPubkeyHex = ctx.ownerPublicKeyHex; }
    const ownedObjects = await fetchOwnedObjects(ctx.call, { address: ctx.address, ownerPublicKeyHex: ctx.ownerPublicKeyHex });
    this.assertCurrent(ctx.generation);
    const result = await executeFastPayTransfer({
      ...ctx, recipientAddress: to, recipientPubkeyHex, amountAtoms, ownedObjects, memo, maxFeeAtoms,
      certificateFinalityMode: import.meta.env?.VITE_FASTPAY_CERTIFICATE_FINALITY === 'true',
    });
    this.assertCurrent(ctx.generation);
    if (result.applyCompletion) {
      this.#applying.set(result.txId, result.applyCompletion);
      void result.applyCompletion.then(() => this.#applying.delete(result.txId));
    }
    return result;
  }
  async pendingFastPayTransfers() {
    this.requireUnlocked();
    const generation = this.#generation;
    const { pendingTransfers } = await import('./lib/fastpay-finality.js');
    this.assertCurrent(generation);
    return pendingTransfers(this.#everydayPublicKeyHex).map(txId => {
      const applyCompletion = this.#applying.get(txId);
      return { txId, status: applyCompletion ? 'certified' : 'stalled', certified: Boolean(applyCompletion), applyCompletion };
    });
  }
  async retryFastPayApply(txId) {
    this.requireUnlocked();
    const generation = this.#generation;
    const ownerPublicKeyHex = this.#everydayPublicKeyHex;
    const wasm = await initWasm();
    const call = (method, params, timeoutMs) => {
      this.assertCurrent(generation);
      return this.call(method, params, timeoutMs);
    };
    const result = await retryFastPayApply({ call, wasm, ownerPublicKeyHex, txId });
    this.assertCurrent(generation);
    return result;
  }
  async mergeFastPay() {
    const ctx = await this.#prepareEverydayContext();
    const ownedObjects = await fetchOwnedObjects(ctx.call, { address: ctx.address, ownerPublicKeyHex: ctx.ownerPublicKeyHex });
    this.assertCurrent(ctx.generation);
    const result = await executeFastPayMerge({ ...ctx, ownedObjects });
    this.assertCurrent(ctx.generation);
    return result;
  }
  async unwrapFromFastPay(amountAtoms, toAddress = this.address) {
    const ctx = await this.#prepareEverydayContext();
    const targetAddress = toAddress || ctx.address;
    const isSelfUnwrap = targetAddress === ctx.address;
    const [ownedObjects, preAcctResp] = await Promise.all([
      fetchOwnedObjects(ctx.call, { address: ctx.address, ownerPublicKeyHex: ctx.ownerPublicKeyHex }),
      isSelfUnwrap ? ctx.call('account', { address: targetAddress }) : Promise.resolve(null),
    ]);
    this.assertCurrent(ctx.generation);
    const before = isSelfUnwrap ? rpcResult(preAcctResp) : null;
    const preBalance = (before?.account || before)?.balance;
    if (isSelfUnwrap && preBalance == null) throw new Error('Could not check your L1 balance. No unwrap was submitted.');
    const baseline = isSelfUnwrap ? BigInt(preBalance) : null;
    const finishSync = isSelfUnwrap ? this.#beginBalanceSync() : () => {};
    try {
      const result = await executeUnwrapFromFastPay({ ...ctx, toAddress: targetAddress, amountAtoms, ownedObjects });
      this.assertCurrent(ctx.generation);
      let accountSynced = true;
      if (isSelfUnwrap) {
        const targetBalance = baseline + result.amountAtoms;
        this.#pendingUnwrap = { targetBalance, inputs: result.certificate.order.inputs };
        accountSynced = await waitForAccountSync({
          call: ctx.call,
          address: targetAddress,
          predicate: account => {
            try { return BigInt(account?.balance ?? 0) >= targetBalance; }
            catch { return false; }
          },
          timeoutMs: 4_000,
          intervalMs: 500,
          assertCurrent: () => this.assertCurrent(ctx.generation),
        });
      }
      this.assertCurrent(ctx.generation);
      return { ...result, accountSynced, balanceSyncEpoch: this.#balanceSyncEpoch };
    } finally {
      finishSync();
    }
  }
  #trackLateSubscribeTimeout(rpc, generation, requestId) {
    if (!rpc || !requestId || !rpc.isOpen) return;
    const targetSocket = rpc.socket;
    let offLate = () => {};
    let offDrop = () => {};
    const detach = () => { offLate(); offDrop(); };
    offLate = rpc.onNotification(event => {
      if (event?.id !== requestId) return;
      detach();
      const subId = event?.ok === true ? event.result?.subscription_id : null;
      if (subId && generation === this.#generation && this.#rpc === rpc && rpc.isOpen && rpc.socket === targetSocket) {
        void rpc.call(
          'wallet_unsubscribe',
          { subscription_id: subId },
          10_000,
          () => generation === this.#generation && this.#rpc === rpc && rpc.socket === targetSocket && rpc.isOpen,
        ).catch(() => {});
      }
    });
    offDrop = rpc.onDisconnect(() => { detach(); });
  }
  async subscribe(handler, {
    reconnectBaseMs = WALLET_RECONNECT_INITIAL_MS,
    retryBaseMs = WALLET_SUBSCRIBE_RETRY_MS,
    subscribeTimeoutMs = WALLET_SUBSCRIBE_TIMEOUT_MS,
  } = {}) {
    this.requireUnlocked();
    const generation = this.#generation;
    const ownerPublicKeyHex = typeof this.#everydayPublicKeyHex === 'string'
      ? this.#everydayPublicKeyHex.trim()
      : '';
    const params = {
      address: this.address,
      ...(ownerPublicKeyHex ? { owner_public_key_hex: ownerPublicKeyHex } : {}),
      include_assets: true,
      interval_ms: WALLET_SUBSCRIBE_INTERVAL_MS,
    };
    this.#rpc ||= new RpcClient();
    const rpc = this.#rpc;
    const initialGuard = () => this.unlocked && generation === this.#generation && this.#rpc === rpc;
    let response;
    try {
      response = rpcResult(await rpc.call('wallet_subscribe', params, subscribeTimeoutMs, initialGuard));
    } catch (error) {
      if (error?.requestId) this.#trackLateSubscribeTimeout(rpc, generation, error.requestId);
      throw error;
    }
    if (!response.subscription_id) throw new Error('Wallet subscription unavailable');
    const initialSocket = rpc.socket;
    if (!this.unlocked || generation !== this.#generation || this.#rpc !== rpc) {
      if (generation === this.#generation && this.#rpc === rpc && rpc.isOpen && rpc.socket === initialSocket) {
        void rpc.call(
          'wallet_unsubscribe',
          { subscription_id: response.subscription_id },
          10_000,
          () => generation === this.#generation && this.#rpc === rpc && rpc.socket === initialSocket && rpc.isOpen,
        ).catch(() => {});
      }
      this.assertCurrent(generation);
      throw new Error('Unlock your L1 wallet');
    }
    let active = true;
    let currentSubscriptionId = response.subscription_id;
    let currentSocket = initialSocket;
    let resubscribeSeq = 0;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let retryTimer = null;
    let retryAttempt = 0;
    const clearTimers = () => {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    };
    const isCurrentSubscription = () => (
      active && this.unlocked && generation === this.#generation && this.#rpc === rpc
    );
    const sendUnsubscribe = (subscriptionId, targetSocket) => {
      if (!subscriptionId || generation !== this.#generation || this.#rpc !== rpc || !rpc.isOpen || rpc.socket !== targetSocket) return;
      void rpc.call(
        'wallet_unsubscribe',
        { subscription_id: subscriptionId },
        10_000,
        () => generation === this.#generation && this.#rpc === rpc && rpc.socket === targetSocket && rpc.isOpen,
      ).catch(() => {});
    };
    let offNotification = () => {};
    let offReconnect = () => {};
    let offDisconnect = () => {};
    const cleanup = () => {
      if (!active) return;
      active = false;
      resubscribeSeq += 1;
      clearTimers();
      const subscriptionId = currentSubscriptionId;
      const targetSocket = currentSocket;
      currentSubscriptionId = null;
      currentSocket = null;
      offNotification();
      offReconnect();
      offDisconnect();
      sendUnsubscribe(subscriptionId, targetSocket);
    };
    const scheduleReconnect = () => {
      if (!isCurrentSubscription() || rpc.isOpen || rpc.connecting || reconnectTimer) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const delay = Math.min(WALLET_RECONNECT_MAX_MS, reconnectBaseMs * (2 ** Math.min(reconnectAttempt, 4)));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!isCurrentSubscription() || rpc.isOpen || rpc.connecting) return;
        rpc.connect().catch(() => {
          if (isCurrentSubscription() && !rpc.isOpen) scheduleReconnect();
        });
      }, delay);
    };
    const scheduleResubscribeRetry = targetSocket => {
      if (!isCurrentSubscription() || !rpc.isOpen || rpc.socket !== targetSocket || retryTimer) return;
      const delay = Math.min(WALLET_RECONNECT_MAX_MS, retryBaseMs * (2 ** Math.min(retryAttempt, 4)));
      retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!isCurrentSubscription() || !rpc.isOpen || rpc.socket !== targetSocket) return;
        void resubscribe();
      }, delay);
    };
    const resubscribe = async () => {
      if (!isCurrentSubscription()) { cleanup(); return; }
      const targetSocket = rpc.socket;
      if (!targetSocket || !rpc.isOpen) return;
      clearTimers();
      reconnectAttempt = 0;
      const seq = ++resubscribeSeq;
      currentSubscriptionId = null;
      currentSocket = null;
      try {
        const next = rpcResult(await rpc.call(
          'wallet_subscribe',
          params,
          subscribeTimeoutMs,
          () => isCurrentSubscription() && rpc.socket === targetSocket && rpc.isOpen,
        ));
        if (!isCurrentSubscription() || seq !== resubscribeSeq || rpc.socket !== targetSocket) {
          if (next?.subscription_id) sendUnsubscribe(next.subscription_id, targetSocket);
          if (!isCurrentSubscription()) cleanup();
          return;
        }
        if (next?.subscription_id) {
          currentSubscriptionId = next.subscription_id;
          currentSocket = targetSocket;
          retryAttempt = 0;
        } else {
          scheduleResubscribeRetry(targetSocket);
        }
      } catch (error) {
        if (error?.requestId) this.#trackLateSubscribeTimeout(rpc, generation, error.requestId);
        if (!isCurrentSubscription()) { cleanup(); return; }
        if (seq !== resubscribeSeq) return;
        if (isL1UnsupportedMethodError(error)) return;
        if (rpc.isOpen && rpc.socket === targetSocket) {
          scheduleResubscribeRetry(targetSocket);
        } else {
          scheduleReconnect();
        }
      }
    };
    offNotification = rpc.onNotification(event => {
      if (!isCurrentSubscription()) { cleanup(); return; }
      if (event?.method === 'wallet_update' && currentSubscriptionId && event.params?.subscription_id === currentSubscriptionId) {
        handler(event.params.snapshot);
      }
    });
    offReconnect = rpc.onReconnect(() => {
      if (!isCurrentSubscription()) { cleanup(); return; }
      retryAttempt = 0;
      void resubscribe();
    });
    offDisconnect = rpc.onDisconnect(() => {
      currentSubscriptionId = null;
      currentSocket = null;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (!isCurrentSubscription()) { cleanup(); return; }
      scheduleReconnect();
    });
    return cleanup;
  }
  async create(passphrase, seed = null) {
    const generation = this.#generation;
    this.assertCurrent(generation);
    if (passphrase.length < 10) throw new Error('Use at least 10 characters');
    if (await loadVault(this.vaultKey)) throw new Error('An L1 wallet already exists for this account');
    const wasm = await initWasm();
    this.assertCurrent(generation);
    let rootEntropy, everydaySeed;
    if (seed) {
      ({ rootEntropy, everydaySeed } = await parseSeedMaterial(seed));
    } else {
      rootEntropy = wasm.random_master_seed();
      everydaySeed = wasm.random_master_seed();
    }
    const result = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, rootEntropy, everydaySeed);
    const vaultPayload = JSON.stringify({ v: 2, rootEntropy, everydaySeed });
    const blob = await encryptVault(vaultPayload, passphrase);
    this.assertCurrent(generation);
    const metadata = {
      profile: 'option-d-pq-v1',
      address: result.address,
      checksummed_address: result.checksummed_address,
      public_key_hex: result.everyday_public_key_hex,
      root_public_key_hex: result.root_public_key_hex,
      chain_id: CHAIN_ID,
    };
    await saveVault(this.vaultKey, blob, metadata);
    this.assertCurrent(generation);
    registerCustodyMaterial({
      seed: rootEntropy,
      backupJson: result.root_backup_json,
      passphrase,
      extra: [everydaySeed, vaultPayload, result.everyday_backup_json],
    });
    this.#rootBackup = result.root_backup_json;
    this.#rootPublicKeyHex = result.root_public_key_hex || null;
    this.#everydayBackup = result.everyday_backup_json;
    this.#everydayPublicKeyHex = result.everyday_public_key_hex;
    this.#xwingKeypair = null;
    this.#keyEpoch = 0;
    this.address = result.address;
    return this.address;
  }
  async unlock(passphrase) {
    const generation = this.#generation;
    const stored = await this.status();
    if (!stored) throw new Error('No L1 wallet found');
    const decrypted = await decryptVault(stored.blob, passphrase);
    const { rootEntropy, everydaySeed } = await parseSeedMaterial(decrypted);
    const wasm = await initWasm();
    this.assertCurrent(generation);
    const result = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, rootEntropy, everydaySeed);
    if (result.address !== stored.metadata?.address || (stored.metadata.chain_id && stored.metadata.chain_id !== CHAIN_ID)) {
      throw new Error(`Backup address or chain does not match ${CHAIN_ID}`);
    }
    registerCustodyMaterial({
      seed: rootEntropy,
      backupJson: result.root_backup_json,
      passphrase,
      extra: [everydaySeed, decrypted, result.everyday_backup_json],
    });
    this.#rootBackup = result.root_backup_json;
    this.#rootPublicKeyHex = result.root_public_key_hex || null;
    this.#everydayBackup = result.everyday_backup_json;
    this.#everydayPublicKeyHex = result.everyday_public_key_hex;
    this.#xwingKeypair = null;
    this.#keyEpoch = 0;
    this.address = result.address;
    return this.address;
  }
  async importBackup(backup, passphrase) {
    const generation = this.#generation;
    this.assertCurrent(generation);
    if (await loadVault(this.vaultKey)) throw new Error('An L1 wallet already exists for this account');
    if (!backup?.vault || !backup?.metadata?.address) throw new Error('Invalid encrypted wallet backup');
    if (backup.metadata.chain_id && backup.metadata.chain_id !== CHAIN_ID) throw new Error('Backup belongs to a different chain');
    const decrypted = await decryptVault(backup.vault, passphrase);
    const { rootEntropy, everydaySeed } = await parseSeedMaterial(decrypted);
    const wasm = await initWasm();
    this.assertCurrent(generation);
    const result = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, rootEntropy, everydaySeed);
    if (result.address !== backup.metadata.address) throw new Error('Backup address does not match its seed');
    const metadata = {
      profile: 'option-d-pq-v1',
      address: result.address,
      checksummed_address: result.checksummed_address,
      public_key_hex: result.everyday_public_key_hex,
      root_public_key_hex: result.root_public_key_hex,
      chain_id: CHAIN_ID,
    };
    const { salt, iv, ciphertext } = backup.vault;
    await saveVault(this.vaultKey, { salt, iv, ciphertext }, metadata);
    this.assertCurrent(generation);
    registerCustodyMaterial({
      seed: rootEntropy,
      backupJson: result.root_backup_json,
      passphrase,
      extra: [everydaySeed, decrypted, result.everyday_backup_json],
    });
    this.#rootBackup = result.root_backup_json;
    this.#rootPublicKeyHex = result.root_public_key_hex || null;
    this.#everydayBackup = result.everyday_backup_json;
    this.#everydayPublicKeyHex = result.everyday_public_key_hex;
    this.#xwingKeypair = null;
    this.#keyEpoch = 0;
    this.address = result.address;
    return this.address;
  }
  async exportBackup() {
    const stored = await this.status();
    if (!stored) throw new Error('No L1 wallet found');
    return { version: 2, vault: stored.blob, metadata: stored.metadata };
  }
}
