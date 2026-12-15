# Docs

## Where this lives in the app

The private library appears when `collaboration.docsEnabled` is set.
Selecting it while signed out opens login.

| Entry | Route or destination | React surface |
| --- | --- | --- |
| Sidebar → Docs | `#docs` | `DocsLibraryView.jsx` |
| Open document | `#docs/<uuid>` → [PFDocs bridge](https://tasknode-pfdocs.fly.dev/tasknode/) | Library iframe |
| Prompt → Save version / Prompt timeline | Within the document | `PromptTimeline.jsx` |
| Library → Devices / Recovery | Within `#docs`, agent setup at `/connect` | `PromptDevices.jsx` and library export |
| Old wiki link | `#docs/<slug>` → `#help/<slug>` | [DocsView.jsx](memory-and-team.md) |

[HYBRID · Task Node v2 · `582d97cd`](../../superstructure/documents-and-prompts/component.toml)

## What users can do

Unlock the library to create a document (`pad`), spreadsheet (`sheet`) or
prompt (`prompt`). Organize folders, share with a resolved identity, revoke
a grant or link a task. For prompts, inspect versions in Prompt Timeline,
approve or revoke Devices and export a Recovery package with encrypted history.

The embedded editor uses the configured PFDocs origin and `/tasknode/` bridge.
`@ODV` and `@coach` can use optional account context. `@prompt` assists with
prompt documents. The browser checks the editor origin and correlates messages
with the active request and channel before acting on replies.

`viewFromLocation` in `app-shell-shared.jsx` treats a 36-character hex-and-hyphen
segment as a document ID. Other nonempty segments open Help. This dispatch
preserves old wiki links without granting access to a private document.

## How it fits together (data layer, APIs & dependencies)

### Library and embedded editor

`src/features/docs-library/DocsLibraryView.jsx` loads `/api/docs/library`,
runs account setup through `/api/docs/setup` and opens an editor iframe. Fly
supplies the PFDocs public origin and the `/tasknode/` bridge path.

`server/collaboration-routes.js` handles `/api/docs/documents`.
Document-specific operations include share, tasks, assistant and odv below a
document UUID. A task link associates the work with a document. It alone
cannot decrypt the document.

Migration 110 separates `docs_accounts`, `docs_documents`,
`docs_access_grants` and `docs_task_links`. Migration 133 adds library
folders. `server/repositories/docs-library.js` manages the library view. A
folder is an organizing choice, separate from access grants.

`server/docs-odv.js` detects mentions, builds requests and limits assistant
input. Text supplied for an answer crosses the service boundary. The editor
and inference service have distinct access to content. The repository does not
contain the whole PFDocs runtime.

The Help browser in `src/features/docs/DocsView.jsx` is a separate surface.
Its public pages are selected by `docs/public-help-manifest.json`. Publishing
a Help page does not create a private document or a sharing grant.

### Prompt history and devices

`server/prompt-routes.js` handles the `/api/docs/prompts/` family. Device
endpoints include `device-key`, `history`, `documents` and `config`. A
terminal session identifies the caller. Device authorization governs key
access.

`server/repositories/prompt-devices.js` tracks registration, approval and
revocation in `prompt_devices`. Revocation can stop future authorized reads.
It cannot recall plaintext that a device already opened.

`server/repositories/prompt-history.js` appends `prompt_history_events`.
Migration 162 permits deletion under parent erasure while the trigger rejects
ordinary mutation. A history timeline is not a guaranteed backup after account
deletion.

Migration 160 extends `docs_documents` with the prompt type. It stores an
encrypted prompt library key on the Docs account. Each history row carries a
document reference, account, creation time and ciphertext.
`src/features/docs-library/PromptTimeline.jsx` renders the history after
decryption.

### What the grant protects

`src/features/docs-library/docs-crypto.js` uses a random root key and
AES-256-GCM for metadata. The grant carries key material or capabilities,
separate from the encrypted local content.

`server/l1/pq-doc-grants.js` defines version 2 grants. The three payload
schemas are `pf.docs.root_key.v1`, `pf.docs.share_grant.v1` and
`pf.docs.device_grant.v1`. A device grant cannot substitute for the root
schema.

The private DOCUMENT envelope wraps the content key for X-Wing recipients,
encrypts payloads with XChaCha20-Poly1305 and binds the content key commitment
under an Option D ML-DSA-87 signature.
Verification checks schema, sender expectations and the requested recipient
key ID when supplied.

`server/repositories/collaboration.js` invokes
`validateDocsEnvelopeForStorage` for root and share writes. The validator also
recognizes legacy v1. A row in the grant table does not by itself identify the
wrapping algorithm.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. Backend grant validation and the companion in
`src/features/collaboration/pq-doc-grants-browser.js` have two-way fixture
coverage. Existing library and device flows still need end-to-end cutover
verification.

The standalone pftdocs work and live L1 editor transition remain incomplete
here. A passing envelope round trip says nothing about the availability of an
external editor or recovery of missing document bodies.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/110_docs_team_collaboration.sql`](../../server/db/migrations/110_docs_team_collaboration.sql)
- [`server/db/migrations/133_docs_library_folders.sql`](../../server/db/migrations/133_docs_library_folders.sql)
- [`server/db/migrations/160_prompt_documents.sql`](../../server/db/migrations/160_prompt_documents.sql)
- [`server/db/migrations/161_prompt_devices.sql`](../../server/db/migrations/161_prompt_devices.sql)
- [`server/db/migrations/162_prompt_history_erasure.sql`](../../server/db/migrations/162_prompt_history_erasure.sql)

### Verification tests

- [`server/l1/pq-doc-grants.test.mjs`](../../server/l1/pq-doc-grants.test.mjs)
- [`scripts/docs-folders-smoke.mjs`](../../scripts/docs-folders-smoke.mjs)
- [`scripts/prompt-device-smoke.mjs`](../../scripts/prompt-device-smoke.mjs)
- [`scripts/prompt-history-smoke.mjs`](../../scripts/prompt-history-smoke.mjs)
- [`scripts/prompt-deletion-smoke.mjs`](../../scripts/prompt-deletion-smoke.mjs)
