# KazTrack Hocuspocus Server

Real-time collaboration server (Hocuspocus + Yjs) that powers **KazTrack
collaborative docs**. One deployment can now serve **many backends** — each
registered through a login-gated admin web UI, with credentials stored
encrypted on disk.

## How it fits together

```
  Browser (KazTrack editor)
        │  wss://  (live edits, Yjs CRDT)
        ▼
  THIS server  ── resolves backend by verifying per-document JWT
        │  ▲
        │  │  POST /documents/{id}/content   (Bearer webhook secret, { markdown })
        │  │  ── KazTrack server-to-server content injection (doc_create / doc_set_content)
        │  │
        │  HTTPS + per-backend webhook secret
        ▼
  KazTrack  /internal/docs/{id}/state   (load on open, save on idle)
```

A signed JWT on every WebSocket connection names the document and the
backend it came from. The server tries each registered backend's `JWT_SECRET`
until one verifies; the matching backend's URL + `WEBHOOK_SECRET` is then used
for all load/save calls on that connection. So **one deployment handles
multiple KazTrack backends**.

### Content injection — `POST /documents/{id}/content`

KazTrack's MCP tools (`doc_create`, `doc_set_content`) seed or change a
document body from Markdown. PHP cannot build a Yjs update, so KazTrack POSTs the
Markdown here and this server applies it through a direct connection — merging
into any live editing session and persisting via the normal save path.

People who have the document open see an `<author> (AI)` cursor typing the
change (at most about 8 seconds). The request returns only after the finished
text is saved. Nothing half-typed is ever saved.

- **Auth:** `Authorization: Bearer <webhook secret>`. The secret is matched
  (constant-time) against each registered backend's `WEBHOOK_SECRET`; an unknown
  secret gets `401`.
- **Body:** `{ "markdown": "…", "mode": "…", "section": "…", "author": "…" }`.
  - `mode`: `replace` (default), `append` or `prepend`.
  - `section`: a heading's text; the write then touches only what is under it.
  - Without `section`, `replace` rewrites the **whole** body.
  - `author`: the name shown on the typing cursor.
- **Response:** `200 { "ok": true }` on success; `{ "ok": false, "error": … }`
  with `401` (unknown secret), `422` (unknown mode or section, another backend
  has a document with this id open, or the change is not saved yet), `400` (too
  large) or `500`.
- **Shared ids:** while one backend's `doc:{id}` is open, other backends cannot
  open or write their document with the same id.
- **Failed saves:** the document stays in memory and is saved again every 5
  seconds until the app accepts it (not after a `4xx` refusal).
- Runs on the **same port** as the WebSocket — no extra listener. On the KazTrack
  side set `HOCUSPOCUS_INTERNAL_URL` to this server's base URL (e.g.
  `https://hocuspocus-server.example.com`) and `HOCUSPOCUS_WEBHOOK_SECRET` to the
  backend's webhook secret.

## Configuration

| Var | Required | What |
|---|---|---|
| `PORT` | no | Listen port. **xCloud sets this automatically.** |
| `ADMIN_SECRET` | yes* | Login secret for the admin UI (≥ 32 chars). Enables registering backends in the browser. |
| `DATA_DIR` | no | Where the encrypted backends file lives (default `./data`). |
| `STORE_DEBOUNCE_MS` | no | How long edits settle before a save is written back (default `2000`). |
| `LARAVEL_INTERNAL_URL` | no | Legacy single-backend URL. |
| `JWT_SECRET` | no | Legacy single-backend JWT secret. |
| `WEBHOOK_SECRET` | no | Legacy single-backend webhook secret. |

\* Required unless you run legacy single-backend mode (all three legacy vars set).

## Admin UI — multi-backend setup (recommended)

This is the primary deployment path. Set `ADMIN_SECRET` and let the UI
manage backends.

**Step 1 — generate and set `ADMIN_SECRET`:**

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Set the output as `ADMIN_SECRET` in your `.env` (local) or in xCloud's
Environment Variables panel.

**Step 2 — register a backend:**

1. Visit your deployment's root URL in a browser.
2. Sign in with your `ADMIN_SECRET`.
3. Click **Add backend**, enter a name and the internal URL of your KazTrack
   app (e.g. `https://app.yourdomain.com`).
4. The server generates a `JWT_SECRET` and `WEBHOOK_SECRET` pair — **copy
   these now, they are shown only once**.
5. Paste them into that KazTrack app's `.env`:
   ```
   HOCUSPOCUS_PUBLIC_URL=wss://<your-hocuspocus-host>
   HOCUSPOCUS_JWT_SECRET=<paste JWT_SECRET here>
   HOCUSPOCUS_WEBHOOK_SECRET=<paste WEBHOOK_SECRET here>
   ```
   then `php artisan config:clear`.

Repeat step 3–5 for each additional backend. You can also regenerate secrets
(e.g. after a rotation) or delete a backend from the same dashboard. To change a
backend's name or URL, delete it and re-create it.

**Encrypted store:**
Backends are persisted to `DATA_DIR/backends.json` (default `./data/backends.json`),
encrypted with a key derived from `ADMIN_SECRET` using AES-256-GCM. Back up
this file alongside your `ADMIN_SECRET`. If you lose `ADMIN_SECRET`, the
stored secrets become unrecoverable — you must regenerate secrets for each
backend and update those apps accordingly.

## Legacy single-backend mode (optional, back-compat)

If you set **all three** legacy vars, the server runs without the admin UI
and routes all traffic to that one backend — no login page is shown:

```bash
LARAVEL_INTERNAL_URL=https://app.yourdomain.com
JWT_SECRET=<same as KazTrack's HOCUSPOCUS_JWT_SECRET>
WEBHOOK_SECRET=<same as KazTrack's HOCUSPOCUS_WEBHOOK_SECRET>
```

Generate secrets:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

This mode exists for backward compatibility. New deployments should use the
admin UI instead.

## Run locally

```bash
cp .env.example .env      # fill in ADMIN_SECRET (and optionally PORT)
npm install
npm start                 # loads .env automatically (Node >= 20.6)
```

Then visit `http://localhost:1234` to reach the admin UI.

## Deploy on xCloud (Node app)

1. Create a **Node** application pointing at this repo/folder.
2. Build command: `npm install`.
3. **Start command:** run node **directly** — use one of:
   - `node --env-file=.env server.js`, or
   - `pm2 start ecosystem.config.cjs` (recommended — sane PM2 defaults).

   > Do **not** use `npm start` under PM2. `npm` spawns node as a grandchild,
   > so on restart the node process orphans and keeps holding the port — the
   > next instance then crashes with `EADDRINUSE`. Running node directly lets
   > PM2 signal and restart it cleanly.
4. Set environment variables:
   - **`ADMIN_SECRET`** — a long random string. The one var you must set for
     a fresh multi-backend deploy.
   - Leave `PORT` to xCloud (it injects it automatically).
   - `DATA_DIR` — optional, defaults to `./data` inside the app directory.
5. xCloud terminates TLS for you, so the public endpoint is `wss://<your-host>`.
6. Visit `https://<your-host>` to sign in and register your backends.

## Notes for production

- **Health check:** `GET /health` (and `/healthz`) returns `{"status":"ok"}` —
  point xCloud's uptime/health probe at it.
- **Resilience:** loads/saves to each backend retry (3×, backing off) so a
  transient hiccup doesn't fail an edit session.
- **TLS / wss** is handled by xCloud's proxy — this app just listens on `PORT`.
- **Graceful restarts:** on `SIGTERM`/`SIGINT` the server flushes all open
  documents before exiting, so deploys don't drop in-flight edits.
- **Scaling:** document state is in-memory (one authority per doc), so run a
  **single instance**. For HA across nodes, add the Hocuspocus Redis extension
  + sticky sessions.
- **Data dir:** `data/` is git-ignored. Back it up in production alongside
  `ADMIN_SECRET`.
- **JWT lifetime:** backends mint short-lived tokens. If you see auth failures
  after long-idle reconnects, raise the backend app's token TTL or add refresh.
