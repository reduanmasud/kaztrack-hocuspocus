# KazTrack Hocuspocus Server

Real-time collaboration server (Hocuspocus + Yjs) that powers **KazTrack
collaborative docs**. Deploy it once; it serves the live editing, presence,
comments-anchoring and version snapshots for **every project/team** in your
KazTrack app.

## How it fits together

```
  Browser (KazTrack editor)
        │  wss://  (live edits, Yjs CRDT)
        ▼
  THIS server  ── verifies a per-document JWT minted by KazTrack
        │
        │  HTTPS + webhook secret
        ▼
  KazTrack  /internal/docs/{id}/state   (load on open, save on idle)
```

There is **nothing project-specific to configure** — routing is by document id
and every connection carries a signed JWT that says which doc it may open and
whether it's read-only. So **one deployment handles all of your projects**.

> Running several *separate* KazTrack backends? Run one instance of this server
> per backend (each with that backend's secrets + URL).

## Configuration

Four env vars (see `.env.example`):

| Var | What |
|---|---|
| `PORT` | Listen port. **xCloud sets this automatically.** |
| `JWT_SECRET` | Same value as KazTrack's `HOCUSPOCUS_JWT_SECRET` (≥ 32 bytes). |
| `WEBHOOK_SECRET` | Same value as KazTrack's `HOCUSPOCUS_WEBHOOK_SECRET`. |
| `LARAVEL_INTERNAL_URL` | Your KazTrack base URL, reachable from this server (e.g. `https://app.yourdomain.com`). |

Generate the secrets:
```bash
php -r "echo bin2hex(random_bytes(32)).PHP_EOL;"   # JWT_SECRET
php -r "echo bin2hex(random_bytes(32)).PHP_EOL;"   # WEBHOOK_SECRET
```

## Run locally

```bash
cp .env.example .env      # fill in the values
npm install
npm start                 # `start` loads .env automatically (Node >= 20.6)
```

## Deploy on xCloud (Node app)

1. Create a **Node** application pointing at this repo/folder.
2. Build command: `npm install`.
3. **Start command:** run node **directly** — use one of:
   - `node --env-file=.env server.js`, or
   - `pm2 start ecosystem.config.cjs` (recommended — sane PM2 defaults).

   > ⚠️ Do **not** use `npm start` under PM2. `npm` spawns node as a grandchild,
   > so on restart the node process orphans and keeps holding the port — the next
   > instance then crashes with `EADDRINUSE` (a 502 crash-loop). Running node
   > directly lets PM2 signal and restart it cleanly.
4. Provide the config **either** way — both work:
   - put a **`.env`** file in the app root (loaded by `--env-file`), **or**
   - set them in xCloud's **Environment Variables** panel.
   Required: `JWT_SECRET`, `WEBHOOK_SECRET`, `LARAVEL_INTERNAL_URL`. Leave `PORT` to xCloud.
4. xCloud terminates TLS for you, so the public endpoint is `wss://<your-host>`.
5. In **KazTrack's** `.env`, point the app at it and use the *same* secrets:
   ```
   HOCUSPOCUS_PUBLIC_URL=wss://<your-host>
   HOCUSPOCUS_JWT_SECRET=<same JWT_SECRET>
   HOCUSPOCUS_WEBHOOK_SECRET=<same WEBHOOK_SECRET>
   ```
   then `php artisan config:clear`.

## Notes for production

- **Health check:** `GET /health` (and `/healthz`) returns `{"status":"ok"}` —
  point xCloud's uptime/health probe at it.
- **Resilience:** loads/saves to KazTrack retry (3×, backing off) so a transient
  hiccup doesn't fail an edit session.
- **TLS / wss** is handled by xCloud's proxy — this app just listens on `PORT`.
- **Keep `/internal/*` private.** It's already guarded by `WEBHOOK_SECRET`, but
  firewall it to this server's network if you can.
- **Graceful restarts:** on `SIGTERM`/`SIGINT` the server flushes all open
  documents before exiting, so deploys don't drop in-flight edits.
- **Scaling:** document state is in-memory (one authority per doc), so run a
  **single instance**. For HA across nodes, add the Hocuspocus Redis extension
  + sticky sessions.
- **JWT lifetime:** KazTrack mints short-lived tokens. If you keep tabs open for
  a long time and see auth failures after reconnects, raise KazTrack's
  `token_ttl` (or add token refresh).
