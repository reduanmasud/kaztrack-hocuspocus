# Content-injection endpoint (Laravel → sidecar)

**Date:** 2026-06-22
**Status:** Approved
**Scope:** `kaztrack-hocuspocus` only. No changes to the Laravel app.

## Problem

The KazTrack Laravel app exposes MCP tools `doc_create` / `doc_set_content` that
seed or replace a document's body from Markdown. PHP cannot synthesize a Yjs CRDT
update, so `App\Services\DocumentContentService` POSTs the Markdown to the sidecar:

```
POST {HOCUSPOCUS_INTERNAL_URL}/documents/{id}/content
Authorization: Bearer {HOCUSPOCUS_WEBHOOK_SECRET}
Content-Type: application/json
{ "markdown": "..." }
```

It expects `200 { "ok": true }`. Any other outcome surfaces to the user as
*"The document sync service rejected the content update."*

The **multi-backend admin-UI refactor of this sidecar dropped that endpoint.**
Plain-HTTP requests now go to the admin router, which 404s anything that isn't
`/health`, `/`, `/login`, `/logout`, or `/api/backends…`. So the Laravel call
returns 404 and body sync fails in production. (The Laravel side is already
correct; it only lacks a live endpoint to talk to.)

## Goal

Re-add the content-injection endpoint, adapted to the multi-backend model, so a
Laravel POST as above injects the Markdown into the live document and persists it
through the normal sync path.

## Approach

Handle the endpoint **on the existing single port**, intercepted in
`src/hocuspocus.js`'s `onRequest` hook *before* it delegates to the admin router.

- `HOCUSPOCUS_INTERNAL_URL = https://hocuspocus-server.kaztrack.com` (the sidecar's
  existing public URL) — **no nginx change, no extra listener.**
- *Rejected alternative:* a separate `CONTENT_PORT` listener (the old build's
  shape). On xCloud's single-injected-port model that needs an extra nginx
  `location` and a second bind for no benefit.

## Components

All changes are in `src/hocuspocus.js` plus new tests. No new files required, no
new dependencies (`@blocknote/server-util` v0.51.4 already provides
`tryParseMarkdownToBlocks` and `blocksToYXmlFragment`).

### 1. `resolveBackendByWebhookSecret(secret, backends)` — pure, exported

Mirrors the existing `resolveBackend`. Constant-time compares the request's bearer
secret against each backend's `webhookSecret` (using `constantTimeEqual` from
`src/crypto.js`); returns the matching backend or `null`. An empty/absent secret
never matches. Unit-tested in isolation like `resolveBackend`.

### 2. Content route inside `onRequest`

Match `POST /documents/(\d+)/content`:

| Condition | Response |
|---|---|
| method/path not matched | fall through to admin router (unchanged behavior) |
| no backend matches the bearer | `401 { ok:false, error:'Unauthorized' }` |
| body exceeds cap | `400 { ok:false, error:'Payload too large' }` |
| injection succeeds | `200 { ok:true }` |
| injection throws | `500 { ok:false, error }` |

The `{ ok:true }` / non-`ok` shape is exactly what `DocumentContentService` checks.
WS upgrades continue to fall through to Hocuspocus untouched.

### 3. `setDocumentContent({ server, documentName, backend, docBackend, markdown })`

```
docBackend.set(documentName, backend)        // BEFORE opening — openDirectConnection skips onAuthenticate
const conn = await server.openDirectConnection(documentName)  // onLoadDocument reads docBackend
try {
  await conn.transact((doc) => {
    const fragment = doc.getXmlFragment('document-store')      // same fragment the editor binds
    fragment.delete(0, fragment.length)                        // replace semantics
    const blocks = parsed markdown (>= 1 block; fallback [{type:'paragraph'}])
    serverEditor.blocksToYXmlFragment(blocks, fragment)
  })
} finally {
  await conn.disconnect()                     // onStoreDocument persists to {backend.url}/internal/docs/{id}/state
}
```

Markdown is parsed with `serverEditor.tryParseMarkdownToBlocks`; an empty result
falls back to a single empty paragraph (BlockNote requires >= 1 block).

## Data flow

```
Laravel  ──POST /documents/42/content (Bearer S, {markdown})──►  onRequest
                                                                  match POST /documents/(\d+)/content
                                                                  resolveBackendByWebhookSecret(S) → backend
                                                                  setDocumentContent(...)
   sidecar ──GET  {backend.url}/internal/docs/42/state──► Laravel (onLoadDocument)
   sidecar ──POST {backend.url}/internal/docs/42/state──► Laravel (onStoreDocument: ydoc_blob + projection)
Laravel  ◄──200 {ok:true}──────────────────────────────────────  onRequest
```

## The critical subtlety: backend-mapping lifecycle

`onLoadDocument` and `onStoreDocument` both look the backend up in the in-memory
`docBackend` map, which is normally populated by `onAuthenticate`.
`openDirectConnection` does **not** trigger `onAuthenticate`, so the handler must
seed `docBackend` before opening.

The risk: `onDisconnect` deletes the map entry when `clientsCount === 0`. For an
injection into a document with **no live editors**, the direct connection's
disconnect can race the (debounced) store, deleting the backend mapping before
`onStoreDocument` fires → *"No backend for document"* and lost content.

**Resolution:** pin the backend mapping for the duration of an injection and
release it only after the store has settled, so `onDisconnect` cannot yank it
mid-store. The exact Hocuspocus disconnect/store ordering is verified empirically
by the integration test below rather than assumed; the pin makes the handler
correct regardless of that ordering. A document that *does* have live editors
keeps its mapping from `onAuthenticate` as before — the pin is additive.

## Error handling

The whole handler is wrapped so a parse/connection/store failure returns
`500 { ok:false, error }` and never crashes the process — consistent with the
admin router's defensive `handle()` wrapper. `res.headersSent` is checked before
writing.

## Testing (`node --test`)

- **Unit — `resolveBackendByWebhookSecret`:** matches the right backend; rejects a
  wrong secret; rejects empty/absent; picks the correct one among multiple
  backends. (Pattern: `test/hocuspocus-routing.test.js`.)
- **Integration — end-to-end injection:** boot the server with a fake Laravel
  backend HTTP server that serves `GET /internal/docs/{id}/state` (empty doc) and
  captures `POST /internal/docs/{id}/state`. Register that backend (legacy-env or
  store). Then:
  - POST valid Markdown with the correct bearer → assert `200 {ok:true}` **and**
    the captured store body's `blocknote_json` / `text_excerpt` reflect the
    injected Markdown (this is what proves the lifecycle pin works).
  - POST with a wrong bearer → `401`, no store call.
  - Re-injecting different Markdown replaces (not appends to) the body.

## Out of scope

- No Laravel / `qa-dashboard-project` changes.
- No admin-UI changes.
- No new env vars — reuses each backend's existing `webhookSecret`.

## Deployment note (operational, not code)

After merge + deploy of this build to the sidecar host and `pm2 restart`, set on
the Laravel side: `HOCUSPOCUS_INTERNAL_URL=https://hocuspocus-server.kaztrack.com`
and `HOCUSPOCUS_WEBHOOK_SECRET` = the registered backend's `webhookSecret`.
Verify with a wrong-token POST returning `401 {ok:false}` (proves routing to the
new handler) before exercising a real `doc_set_content`.
