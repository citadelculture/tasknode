# Messages & the pf.msg.v1 Protocol

[HYBRID · Task Node v2 · `a1c87617`](../../superstructure/messages-and-pq-protocol/component.toml)

There are two different paths for messages. A member opening the inbox uses
encrypted Nostr events. Application developers sealing a Context document or
task payload use the Post Fiat envelope codec. The paths do not share a
mailbox.

## The inbox in this revision

`src/features/messages/MessagesView.jsx` obtains configuration from
`/api/messages/bootstrap`, manages a public identity at
`/api/messages/identity` and resolves a handle through
`/api/messages/resolve`.

`server/collaboration-routes.js` and `server/repositories/nostr-messages.js`
support that lookup. Migration 110 stores the binding in
`account_nostr_identities`. This is a public-key directory. It cannot supply
the private key or recover lost message bodies.

`src/features/messages/nostr-messages.js` uses NIP-17 to produce separate
sender and recipient copies. The browser uses NIP-44 conversation keys for
decryption. Relays receive kind 1059 gift wraps.

The reader verifies the wrap and recipient, opens the seal and checks the
inner kind 14 rumor against its hash and author. It allows for randomized
timestamps in live subscriptions. Sorting solely by arrival can misrepresent
conversation order.

`src/extensions/builtins.jsx` checks the runtime Messages flag before offering
this view. The Fly configuration enables it. The wallet-derived Nostr identity
and the X-Wing message key binding below serve different transports.

## The L1 envelope contract

`shared/l1-message-protocol.js` defines browser-safe constants, key domains,
associated data and size bounds. `server/l1/message-codec.js` handles wire
encoding. `server/l1/message-protocol.js` signs, verifies, seals and opens the
actual bytes.

The `pf.msg.v1` envelope and the `pf.ptr` v5 memo have different jobs. An IPFS
raw block holds content. A transfer can carry a compact pointer. The chain
transaction does not include every byte of a large attachment.

Verify the CID or metadata hash and signature against the raw bytes before
trusting decoded content. With Option D the signer uses ML-DSA-87. Resolve the
appointed everyday public key for the claimed account and epoch. Compatibility
code also supports ML-DSA-65.

A signed MessageKeyBinding authenticates the recipient's X-Wing key. An older
binding must not silently replace a newer epoch. For private content, derive
the wrapping key from encapsulation and protect content with
XChaCha20-Poly1305.

The key commitment detects a wrong content key. SEALED mode blinds recipient
identifiers. PUBLIC data does not acquire confidentiality merely because its
signature verifies.

Manifest chunks bind their index into associated data. Assembly checks the
blocks and plaintext bounds. The shared manifest ceiling is 16 MiB. A valid
root alone cannot repair a missing chunk.

## Private payment proxy

`server/l1/pq-routes.js` handles POST requests under `/api/l1/pq/` for
snapshot, page, authorize, submit and receipt. It requires login, bounded JSON
objects and a configured upstream. It rejects wallet custody material.

The proxy forwards to a private payment service and checks the response. It
does not implement an inbox, a relay subscription or a conversion from Nostr
events to FastPay orders.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. The server codec and FastPay/IPFS pointer use
cases have tests. MessagesView still sends through Nostr NIP-17. It has no
end-to-end FastPay or `pf.msg.v1` send and receive flow here.

A successful codec fixture shows the parties can verify and decrypt matching
bytes. It cannot establish a public key binding, funded transfer, retained
block or recipient delivery on the live network.

## Migration references

- [`server/db/migrations/110_docs_team_collaboration.sql`](../../server/db/migrations/110_docs_team_collaboration.sql)

## Verification

- [`scripts/nostr-messages-smoke.mjs`](../../scripts/nostr-messages-smoke.mjs)
- [`scripts/nostr-signing-guard.test.mjs`](../../scripts/nostr-signing-guard.test.mjs)
- [`server/l1/message-protocol-v5.test.mjs`](../../server/l1/message-protocol-v5.test.mjs)
- [`server/l1/pq-routes.test.mjs`](../../server/l1/pq-routes.test.mjs)
