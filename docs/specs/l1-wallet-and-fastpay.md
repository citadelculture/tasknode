# Wallet (L1 FastPay & Legacy)

## Where this lives in the app

[Payment latency and certificate recovery](l1-gateway-wallet-latency-v1.md)

The sidebar **Wallet** action calls `openWalletSummary` in `src/app/App.jsx`.
It opens `#wallet` in both modes, subject to the Legacy unlock prompt.
`#l1-wallet` is also a direct L1 entry when the feature is enabled.

| Entry | Route or destination | React surface |
| --- | --- | --- |
| Sidebar footer → Post Fiat L1 / Legacy | Account preference, no new hash | `NetworkModeSwitch` in `NetworkModeUi.jsx` |
| Wallet or Profile menu → Wallet | `#wallet` | `PrimaryWalletView.jsx` selects `L1WalletView.jsx` or Legacy `WalletView.jsx` |
| Direct L1 entry | `#l1-wallet` | `src/features/wallet/l1/L1WalletView.jsx` |
| L1 banner → Set up wallet / Port history | Wallet or [History Port](chain-replay-and-indexers.md) modal | `NetworkModeBanner` and `HistoryPortModal` |
| Protocol references | [FastPay article](https://postfiat.org/blog/sub-second-post-quantum-fastpay-x402/) · [FastPay guide](https://postfiat.org/guides/fastpay/) | External reading |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/l1-wallet-and-fastpay/component.toml)

## What users can do

Create, restore or unlock the local Option D wallet. It uses an SLH-DSA root
and ML-DSA-87 everyday signing key. **Wallet tools** offers Download encrypted
backup, Legacy wallet (r…) when the host supplies the callback, and Lock L1
wallet. Forced L1-only mode hides the switch and Legacy escape. Direct L1
entry also lacks the Legacy callback.

| Seven L1 tabs | Action |
| --- | --- |
| Home | Inspect balances and holdings, manage FastPay. |
| Deposit & withdraw | Move USDC through [bridge flows](solana-and-evm-bridges.md). |
| NAVCoins | Browse the [gallery and reserve snapshots](navcoin-markets.md). |
| Market | Select a NAVCoin for order book trading or subscription. |
| Cash in | Check redemption terms for eligible units. |
| Send | Transfer PFT or PFUSDC to a Post Fiat address. |
| Activity | Follow signed transactions and incoming payments. |

Tabs use local state. **Issuer desk** has an operator label in the source,
but the consumer navigation omits it and directs issuer actions to the CLI.
In Legacy mode a linked wallet may prompt for vault unlock before opening.

## How it fits together (data layer, APIs & dependencies)

### Account and custody

`src/app/NetworkMode.jsx` and `src/app/network-mode-store.js` synchronize the
account selection through `/api/account/network-mode`. Migration 182
distinguishes `legacy` on postfiatd from `l1_testnet_1` on postfiat-testnet-1.

The browser can update the selection before the request completes. Use the
server's resolved mode after a failed change. The selection neither copies
funds nor reassigns the chain on existing tasks.

`src/features/wallet/l1/core.js` uses the WASM `root_wallet_keygen` export
with chain ID, genesis hash, protocol version, root entropy and everyday seed.
The bindings in `src/features/wallet/l1/wasm/postfiat_wallet_wasm.js` describe
SLH-DSA-SHA2-256s root authority and ML-DSA-87 everyday consent.

`shared/l1-unified-kdf.js` also contains BIP39 and SHA3-384 derivation
helpers, older ML-DSA-65 support and Option D backup import. The latter checks
a supplied public key against the derived one. A derived string alone cannot
establish a chain appointment.

`src/features/wallet/l1/lib/vault.js` uses PBKDF2 and AES-256-GCM. Signing
needs an unlocked current wallet. Neither the root backup nor everyday secret
belongs in an RPC request.

### Appointment and payment

The core checks account state before calling `root_wallet_appoint_everyday`.
An unfunded account can remain unappointed. After submission the wallet reads
the epoch again. A pending appointment can outlive the polling deadline.

`src/features/wallet/l1/FastPayPanel.jsx` exposes operations implemented in
`src/features/wallet/l1/lib/fastpay.js`. Wrapping uses consensus funds and
sequence. Sending spends versioned owned objects and returns any change.

Merge consolidates fragments and needs at least two usable objects. An input
limit can prevent a send even when the total looks sufficient. Fees must fit
within the selected value.

The transfer and merge paths collect validator votes with `owned_sign_v3` and
apply a certificate through `owned_apply_v3`. Unwrap uses
`owned_unwrap_sign_v3` and `owned_unwrap_apply_v3`.

For self-unwrap, the core checks that the consumed inputs disappear and
consensus balance reaches the expected target. A lagging read yields
`unwrap_sync_pending`. Do not count the same value in both balances.

On Home, **Add to FastPay** wraps PFT and **Unwrap to L1** returns it to
consensus. The [sidebar credit pill](ai-inference-and-billing.md) hides
the Legacy PFT and vault rows in L1 mode.

### Activity and recovery

For WebSocket push the browser calls `wallet_subscribe` over `/api/l1/rpc`. It tracks the current
socket, resubscribes after reconnect and drops late subscriptions. A push
prompts a refresh. It cannot replace final receipt evidence.

`src/features/wallet/l1/Activity.jsx` presents history. The server exposes
`/api/l1/history`. `server/l1/submit-recovery.js` looks for an exact signed
envelope in committed single-transaction batches after transport failure. It
never resubmits.

The subscription tests simulate a second disconnect during resubscription.
They also assert that locking the wallet or switching accounts stops updates,
so an old socket cannot populate a new account view.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE denotes the configured Option D wallet integration on
`postfiat-testnet-1`. Actual payment depends on the relay, appointment,
funding and validator responses. No wallet was unlocked or payment attempted
for this catalog.

Legacy PFTL uses `src/wallet-core.js`, `/api/wallet/balance`,
`/api/wallet/send/prepare` and `/api/wallet/send/submit`. The linked wallet
records in 103 and 181 are distinct. An XRPL-style signature cannot authorize
the Option D transaction.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/046_wallet_initiation_grants.sql`](../../server/db/migrations/046_wallet_initiation_grants.sql)
- [`server/db/migrations/103_account_linked_wallets.sql`](../../server/db/migrations/103_account_linked_wallets.sql)
- [`server/db/migrations/181_account_l1_wallets.sql`](../../server/db/migrations/181_account_l1_wallets.sql)
- [`server/db/migrations/182_account_network_preferences.sql`](../../server/db/migrations/182_account_network_preferences.sql)

### Verification tests

- [`src/features/wallet/l1/lib/fastpay.test.mjs`](../../src/features/wallet/l1/lib/fastpay.test.mjs)
- [`src/features/wallet/l1/lib/wallet-subscribe.test.mjs`](../../src/features/wallet/l1/lib/wallet-subscribe.test.mjs)
- [`src/features/wallet/l1/lib/tx-builder.test.js`](../../src/features/wallet/l1/lib/tx-builder.test.js)
- [`src/features/wallet/l1/custody-browser.test.mjs`](../../src/features/wallet/l1/custody-browser.test.mjs)
- [`server/l1/submit-recovery.test.mjs`](../../server/l1/submit-recovery.test.mjs)
- [`src/app/network-mode-store.test.mjs`](../../src/app/network-mode-store.test.mjs)
