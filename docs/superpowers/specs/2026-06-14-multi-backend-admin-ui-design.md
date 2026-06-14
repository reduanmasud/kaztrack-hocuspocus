# Design: Multi-backend support + admin UI

**Date:** 2026-06-14
**Status:** Approved (design phase)
**Component:** kaztrack-hocuspocus server

## Problem

Today the server serves a **single** backend. The internal URL and its secret
pair (`LARAVEL_INTERNAL_URL`, `JWT_SECRET`, `WEBHOOK_SECRET`) are fixed in
`.env`, and the only HTTP surface is `GET /health`. To serve another backend you
must deploy a second instance.

We want one open-source deployment that **anyone** can stand up and then, through
a protected web page, register **as many internal backends as they like** —
without editing `.env` or redeploying.

## Goals

- A good-looking page at the root URL (`/`).
- Gate it behind a single login secret kept in `.env`.
- After login, an admin can create / edit / delete backend entries
  ("authentications"). Each entry is a generic **internal URL** + its own
  credentials.
- Persist entries **securely** so the stored secrets are not readable off the
  box by another user.
- Route every WebSocket connection to the correct backend automatically.
- Keep existing single-backend `.env` deployments working unchanged.

## Non-goals

- Multi-admin / role-based accounts. One shared login secret is enough.
- Horizontal scaling / Redis. Still a single in-memory authority per doc.
- Per-tenant hostnames / wildcard DNS.

## Terminology

- **Backend** — a registered internal app the server loads/saves documents from.
  Was Laravel-specific; now generic. Has: `id`, `name`, `url`, `jwtSecret`,
  `webhookSecret`, `createdAt`.
- **Admin** — whoever holds `ADMIN_SECRET`.

## Architecture

The process keeps its single port. Incoming requests split by type:

```
            ┌──────────────────────────────────────────────┐
  Browser ──┤  WebSocket upgrade  →  Hocuspocus (Yjs)       │
   (editor) │       │ onAuthenticate: match JWT → backend   │
            │       │ onLoad/onStore: use backend.url + wh  │
            │                                               │
  Browser ──┤  Plain HTTP  →  admin router                  │
   (admin)  │     GET  /            login page / dashboard  │
            │     POST /login       check ADMIN_SECRET      │
            │     POST /logout                              │
            │     GET  /api/backends     (session required) │
            │     POST /api/backends     create             │
            │     PUT  /api/backends/:id edit               │
            │     DEL  /api/backends/:id delete             │
            │     GET  /health /healthz  (public)           │
            └──────────────────────────────────────────────┘
                              │
                              ▼
                    BackendStore (encrypted JSON on disk)
```

### Module boundaries (many small files)

- `server.js` — wires Hocuspocus + admin router onto one port; lifecycle.
- `src/config.js` — reads env (`PORT`, `ADMIN_SECRET`, optional legacy vars),
  fails fast if `ADMIN_SECRET` missing.
- `src/store.js` — `BackendStore`: CRUD over backends, encrypt/decrypt at rest,
  atomic file writes, in-memory cache. Public API:
  `list()`, `get(id)`, `create(input)`, `update(id, patch)`, `remove(id)`,
  `all()` (decrypted, for routing).
- `src/crypto.js` — `encrypt(plaintext)` / `decrypt(blob)` (AES-256-GCM), key
  derived from `ADMIN_SECRET`; `sign(payload)` / `verify(token)` for the session
  cookie (HMAC-SHA256); `generateSecret()` (32 random bytes hex).
- `src/session.js` — issue/verify signed httpOnly session cookie; middleware
  guard.
- `src/admin-router.js` — HTTP route handlers (login, logout, backends CRUD).
- `src/hocuspocus.js` — builds the Hocuspocus instance; auth + load + store now
  resolve a backend via the store instead of reading globals.
- `src/views/` — server-rendered HTML (login page, dashboard). Minimal inline
  CSS, no build step.

## Data flow

### Admin login
1. `GET /` with no/invalid session cookie → render login page.
2. `POST /login` with the secret → constant-time compare against `ADMIN_SECRET`.
   On match, set `Set-Cookie: hp_session=<signed>; HttpOnly; SameSite=Strict;
   Secure; Max-Age=…`. Redirect to `/`.
3. `GET /` with valid cookie → render dashboard (backend list).
4. `POST /logout` clears the cookie.

Brute-force guard: simple in-memory rate limit on `/login` (e.g. N attempts per
IP per window) with a small delay on failure.

### Create a backend ("authentication")
1. Dashboard → "Add backend" → form: **name**, **internal URL**.
2. Server validates the URL (http/https, no trailing slash), **generates**
   `jwtSecret` (≥32 bytes) and `webhookSecret`, persists the entry (secrets
   encrypted), and returns the two secrets **once** in the response so the admin
   can paste them into that app's config. They are shown once; afterwards the UI
   only shows masked values (a "regenerate" action re-issues them).

### Routing a connection (onAuthenticate)
1. Browser connects with its JWT.
2. Server iterates `store.all()` and tries `jwt.verify(token, backend.jwtSecret)`.
   First backend whose secret validates **and** whose token's `doc` claim matches
   the requested `documentName` wins. Attach `{ backendId }` to the connection
   context.
3. No match → reject `Invalid token`.

### Load / store (onLoadDocument / onStoreDocument)
- Resolve the backend by the `backendId` stored on the connection/document
  context, then call `${backend.url}/internal/docs/{id}/state` with
  `Authorization: Bearer ${backend.webhookSecret}` (load = GET, store = POST),
  reusing the existing retry wrapper and BlockNote projection logic.
- Mapping doc → backend: record the resolving `backendId` in the Hocuspocus
  document context during `onAuthenticate`/`onLoadDocument` so stores target the
  same backend.

## Secure storage

- File: `data/backends.json` (configurable via `DATA_DIR`), created `0600`,
  directory `0700`. Added to `.gitignore`.
- Each record stores `jwtSecret`/`webhookSecret` as AES-256-GCM blobs
  (`{ iv, tag, ciphertext }`, base64). Key = `scrypt(ADMIN_SECRET, fixedSalt)`.
  Non-secret fields (`id`, `name`, `url`, `createdAt`) stored in clear for
  listing.
- Atomic writes: write temp file then `rename` to avoid corruption on crash.
- Rationale for JSON over SQLite: zero new dependencies, trivial to back up,
  fine for the expected handful of backends.

## Backward compatibility

On boot, if legacy `LARAVEL_INTERNAL_URL` + `JWT_SECRET` + `WEBHOOK_SECRET` are
present in `.env`, expose them as a read-only **"default" backend** in routing
(not written to the store, not editable in the UI, clearly labeled). Existing
deployments keep working with no change.

`ADMIN_SECRET` gates the admin UI only:
- If `ADMIN_SECRET` is set → admin UI + dynamic backends are enabled.
- If `ADMIN_SECRET` is unset but a legacy backend is configured → the server
  boots and serves docs for the legacy backend; admin routes return a clear
  "admin disabled — set ADMIN_SECRET" page (no login possible).
- If **neither** `ADMIN_SECRET` nor a legacy backend is configured → fail fast on
  boot with a message telling the operator to set `ADMIN_SECRET`.

This keeps old single-backend `.env` deployments working untouched while making
`ADMIN_SECRET` the one thing a fresh open-source deploy must set.

## Error handling

- Missing `ADMIN_SECRET` → fail fast on boot (as today for required env).
- Corrupt / undecryptable store file → log loudly, refuse to start (don't
  silently drop backends).
- Invalid URL on create/edit → 400 with a clear message in the UI.
- WS token matching no backend → reject with `Invalid token` (unchanged
  behavior, just now checked across N backends).
- Backend deleted while a doc is open → in-flight saves for that doc fail
  gracefully and are logged; new connections rejected.

## Security considerations

- `ADMIN_SECRET` never sent to the browser; only an HMAC session token is.
- Cookie: `HttpOnly`, `SameSite=Strict`, `Secure` (TLS terminated by xCloud).
- Constant-time secret comparison; login rate limiting.
- Secrets encrypted at rest; file perms locked down; file gitignored.
- `/internal/*` and admin `/api/*` separated; admin APIs require a valid session.
- Generated secrets are ≥32 bytes; JWT secret length validated.

## Testing strategy

- **Unit:** `crypto` (encrypt→decrypt round-trip, tamper detection), `store`
  (CRUD, encryption at rest, atomic write), `session` (sign/verify, expiry,
  tamper), config (fail-fast).
- **Integration:** admin router (login success/failure, rate limit, backends
  CRUD with session, 401 without session); routing (JWT minted with backend A's
  secret resolves to backend A; wrong secret rejected; legacy backend path).
- **Manual:** browse `/`, log in, add a backend, copy secrets, connect an editor
  and confirm load/save round-trips to the right backend.

## Open questions / future

- Optional `ENCRYPTION_KEY` separate from `ADMIN_SECRET` so rotating the login
  secret doesn't require re-encrypting the store (deferred; derive from
  `ADMIN_SECRET` for v1).
- Per-backend health indicator in the dashboard (deferred).
