# Deposit & Withdraw (Solana & EVM Bridges)

## Where this lives in the app

Open **Deposit & withdraw** inside the [L1 wallet](l1-wallet-and-fastpay.md).
The direction and source are controls within the tab.

| Entry | Route or destination | React surface under `src/features/wallet/l1/bridge/` |
| --- | --- | --- |
| Wallet → Deposit & withdraw | `#wallet` in L1 mode or `#l1-wallet` | `index.jsx` and `Withdraw.jsx` |
| Deposit USDC → Solana / Ethereum | [Phantom](https://phantom.com/download) / [MetaMask](https://metamask.io/download/) | `SolanaDeposit.jsx` / Ethereum deposit in `index.jsx` |
| Withdraw USDC | `https://explorer.solana.com/tx/<signature>` or `https://etherscan.io/tx/<hash>` | `SolanaWithdraw.jsx`, `SolanaPayout.jsx` and `EthereumWithdraw.jsx` |
| Legacy Ethereum account funding | `#settings/billing` | [BillingSettings](ai-inference-and-billing.md) |

[CODE · Task Node v2 · `582d97cd`](../../superstructure/solana-and-evm-bridges/component.toml)

## What users can do

For Solana, connect Phantom, check the proving window and deposit intent,
sign a USDC deposit, then track the proof and PFUSDC credit. For Ethereum,
connect MetaMask, choose an amount, approve USDC and deposit. Follow approval
and deposit transactions on Etherscan.

Withdrawals require a destination, readiness checks, an L1 burn and a
separate payout. Keep the existing job reference if confirmation is delayed.
Legacy Ethereum deposits for usage credit have a separate account ledger.

## How it fits together (data layer, APIs & dependencies)

### Routing and readiness

`server/l1/bridge-routes.js` dispatches the wallet's `/api/l1/bridge`
requests. The default upstream prefix is `/api/bridge`. Keep the signed-in
account boundary distinct from the service credential used by the relay.

`server/l1/solana-bridge.js` handles the Solana suffixes for readiness,
intent, send, recovery, jobs and release. Readiness must agree with the
configured vault, mint and verifier. A cached page cannot guarantee the relay
is still accepting transfers.

`server/l1/proving-window.js` parses `L1_PROVING_WINDOW_UTC` as a same-day UTC
interval. Empty, reversed, overnight or malformed intervals do not announce a
window. Missing window metadata is insufficient to infer the prover is
running.

The Solana deposit and both withdrawal readiness responses can include server
time and window data. `src/features/wallet/l1/bridge/use-proving-window.js`
drives the browser display. Eligibility depends on service state as well as
time.

### From intent to credit

`src/features/wallet/l1/bridge/SolanaDeposit.jsx` selects the Phantom Solana
provider. The browser signing path here is Phantom-only.
`server/l1/solana-vault.js` constructs the classic SPL Token deposit using the
vault program and derived addresses.

`src/features/wallet/l1/bridge/solana-shape.js` checks the transaction against
expected deposit parameters. `src/features/wallet/l1/bridge/solana-session.js`
checks intent before opening Phantom and checks the signed reply before
forwarding bytes.

A durable nonce lease belongs to the signed-in holder. Refusal before signing
releases it. A signature can outlive a brief readiness interval, so the
service checks that deposits remain open before broadcasting and during
retries.

A recorded Solana transaction is only the source leg. Follow the job and
reconcile the proof transaction on L1. Recovery should recover the existing
signature and job without requesting another Phantom signature.

### Burn and payout

`server/l1/withdrawal-routes.js` handles `/api/l1/bridge/solana/withdrawals`
and the separate EVM withdrawal family. The service classifies the Solana
recipient before burn construction. A failed lookup cannot authorize the
address.

The holder signs the burn. Registration checks accepted burn evidence against
the wallet at the session boundary. The payout job has its own status. An
accepted burn alone cannot establish a Solana transfer.

The application may display a recent ready response during refresh. Chain
reserve checks, a working prover, the vault program-derived address and payout
service remain prerequisites. Do not repeat a burn to resolve an unknown
payout.

`server/l1/release-config.js` checks `L1_SOLANA_WITHDRAWALS_ENABLED` and the
service origin on the host talking to the payout worker. The public Fly
configuration alone cannot establish the state of that host.

### Legacy Ethereum top-ups

`/api/usage/top-up/start` and `/api/usage/top-up/sync` reach account funding
logic. Migration 117 stores `ethereum_deposit_accounts` and
`ethereum_deposit_allocator`. `server/ethereum-deposits.js` distinguishes
pending balances from balances eligible for credit.

The separate EVM bridge adapter accepts the ethereum-mainnet-usdc-v1 route for
source chain 1, checks deposit transaction identity and forwards jobs to the
proxy. `src/features/wallet/l1/bridge/EthereumWithdraw.jsx` reads withdrawal
readiness and follows a burn by ID.

The verifier compares observed and previously credited amounts. An inference
credit in Task Node does not represent minted PFUSDC or a completed
cross-chain withdrawal.

## v2 Quantum-Resistant Chain Status & Known Gaps

CODE describes the bridge integration for `postfiat-testnet-1`. Deposit
proving is gated. Treat withdrawals as blocked pending chain, prover and PDA
readiness. The legacy top-up verifier has a separate deployment dependency on
Ethereum RPC.

The fixtures cover shape checks, route selection and refusal. No live deposit,
proof, burn or destination payout is established by this revision alone.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/117_ethereum_deposit_accounts.sql`](../../server/db/migrations/117_ethereum_deposit_accounts.sql)

### Verification tests

- [`server/l1/solana-bridge.test.mjs`](../../server/l1/solana-bridge.test.mjs)
- [`server/l1/proving-window.test.mjs`](../../server/l1/proving-window.test.mjs)
- [`server/l1/withdrawal-routes.test.mjs`](../../server/l1/withdrawal-routes.test.mjs)
- [`src/features/wallet/l1/bridge/solana-withdrawal.test.mjs`](../../src/features/wallet/l1/bridge/solana-withdrawal.test.mjs)
- [`scripts/ethereum-deposit-smoke.mjs`](../../scripts/ethereum-deposit-smoke.mjs)
