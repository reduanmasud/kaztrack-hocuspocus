# Multi-backend Support + Admin UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one deployment serve many internal backends, registered through a login-gated web admin page, with credentials stored encrypted on disk — while existing single-backend `.env` deployments keep working untouched.

**Architecture:** Keep the single-port process. Plain-HTTP requests go to an admin router (login + backends CRUD, server-rendered HTML, signed httpOnly session cookie). WebSocket connections resolve their backend by trying each registered backend's `jwtSecret` until one verifies the token; load/save then target that backend's URL + `webhookSecret`. Backends persist to an encrypted JSON file. Everything is split into small focused modules under `src/`.

**Tech Stack:** Node 20+ (built-ins only: `node:http` via Hocuspocus `onRequest`, `node:crypto`, `node:fs`), `@hocuspocus/server`, `jsonwebtoken`, `yjs`, `@blocknote/server-util`. Tests use the built-in `node:test` runner — no new dependencies.

---

## File Structure

- Create: `src/config.js` — load + validate env, build legacy backend.
- Create: `src/crypto.js` — AES-256-GCM encrypt/decrypt, key derivation, secret generation, constant-time compare.
- Create: `src/session.js` — issue/verify signed session cookie token.
- Create: `src/store.js` — `BackendStore` (encrypted CRUD over `data/backends.json`) + `normalizeUrl`.
- Create: `src/http-util.js` — read request body, parse cookies, redirect/json/html helpers.
- Create: `src/views.js` — login page + dashboard HTML.
- Create: `src/admin-router.js` — `createAdminRouter({ store, config })` returning `handle(req, res) => boolean`.
- Create: `src/hocuspocus.js` — `buildServer({ store, config })` with backend-resolving auth/load/store.
- Modify: `server.js` — wire config + store + admin router + hocuspocus; lifecycle.
- Modify: `package.json` — add `"test": "node --test"`.
- Modify: `.gitignore` — add `data/`.
- Modify: `.env.example` — add `ADMIN_SECRET`, mark legacy vars optional.
- Modify: `README.md` — document the admin UI + multi-backend flow.
- Create tests: `test/crypto.test.js`, `test/session.test.js`, `test/store.test.js`, `test/config.test.js`, `test/admin-router.test.js`, `test/hocuspocus-routing.test.js`.

---

## Task 1: Test script + crypto module

**Files:**
- Modify: `package.json`
- Create: `src/crypto.js`
- Test: `test/crypto.test.js`

- [ ] **Step 1: Add the test script**

In `package.json`, add to `"scripts"`:

```json
"scripts": {
  "start": "node --env-file=.env server.js",
  "test": "node --test"
}
```

- [ ] **Step 2: Write the failing test**

Create `test/crypto.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveKey, encrypt, decrypt, generateSecret, constantTimeEqual } from '../src/crypto.js';

test('encrypt → decrypt round-trips', () => {
  const key = deriveKey('a-test-admin-secret-value');
  const blob = encrypt('super-secret-value', key);
  assert.notEqual(blob.ct, 'super-secret-value');
  assert.equal(decrypt(blob, key), 'super-secret-value');
});

test('decrypt detects tampering', () => {
  const key = deriveKey('a-test-admin-secret-value');
  const blob = encrypt('hello', key);
  const tampered = { ...blob, ct: Buffer.from('zzzz').toString('base64') };
  assert.throws(() => decrypt(tampered, key));
});

test('generateSecret returns 64 hex chars (32 bytes)', () => {
  const s = generateSecret();
  assert.match(s, /^[0-9a-f]{64}$/);
  assert.notEqual(generateSecret(), s);
});

test('constantTimeEqual compares correctly', () => {
  assert.equal(constantTimeEqual('abc', 'abc'), true);
  assert.equal(constantTimeEqual('abc', 'abd'), false);
  assert.equal(constantTimeEqual('abc', 'abcd'), false);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test test/crypto.test.js`
Expected: FAIL — cannot find module `../src/crypto.js`.

- [ ] **Step 4: Write the implementation**

Create `src/crypto.js`:

```js
import crypto from 'node:crypto';

// Fixed salt: the secret entropy comes from ADMIN_SECRET, not the salt.
const SALT = 'kaztrack-hocuspocus.kdf.v1';

export function deriveKey(secret) {
  return crypto.scryptSync(secret, SALT, 32);
}

export function encrypt(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

export function decrypt(blob, key) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(blob.ct, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function generateSecret() {
  return crypto.randomBytes(32).toString('hex');
}

export function constantTimeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `node --test test/crypto.test.js`
Expected: PASS (4 tests).

- [ ] **Step 6: Commit**

```bash
git add package.json src/crypto.js test/crypto.test.js
git commit -m "feat: add crypto module (AES-256-GCM, key derivation, secret gen)"
```

---

## Task 2: Session token module

**Files:**
- Create: `src/session.js`
- Test: `test/session.test.js`

- [ ] **Step 1: Write the failing test**

Create `test/session.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueSession, verifySession } from '../src/session.js';

const SECRET = 'admin-secret-for-sessions';

test('issued session verifies', () => {
  const token = issueSession(SECRET);
  assert.equal(verifySession(token, SECRET), true);
});

test('wrong secret fails', () => {
  const token = issueSession(SECRET);
  assert.equal(verifySession(token, 'other-secret'), false);
});

test('tampered payload fails', () => {
  const token = issueSession(SECRET);
  const [, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ exp: Date.now() + 1e9 })).toString('base64url') + '.' + sig;
  assert.equal(verifySession(forged, SECRET), false);
});

test('expired session fails', () => {
  const now = 1_000_000;
  const token = issueSession(SECRET, 1000, now);
  assert.equal(verifySession(token, SECRET, now + 500), true);
  assert.equal(verifySession(token, SECRET, now + 2000), false);
});

test('garbage tokens fail safely', () => {
  assert.equal(verifySession('', SECRET), false);
  assert.equal(verifySession('nodot', SECRET), false);
  assert.equal(verifySession(undefined, SECRET), false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/session.test.js`
Expected: FAIL — cannot find module `../src/session.js`.

- [ ] **Step 3: Write the implementation**

Create `src/session.js`:

```js
import crypto from 'node:crypto';

function hmac(data, secret) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000; // 12h

export function issueSession(secret, ttlMs = DEFAULT_TTL_MS, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ exp: now + ttlMs })).toString('base64url');
  return `${payload}.${hmac(payload, secret)}`;
}

export function verifySession(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expected = hmac(payload, secret);
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof exp === 'number' && exp > now;
  } catch {
    return false;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/session.test.js`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/session.js test/session.test.js
git commit -m "feat: add signed session-cookie token module"
```

---

## Task 3: BackendStore + URL normalization

**Files:**
- Create: `src/store.js`
- Test: `test/store.test.js`

- [ ] **Step 1: Write the failing test**

Create `test/store.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BackendStore, normalizeUrl } from '../src/store.js';

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-store-'));
  return new BackendStore({ dataDir: dir, adminSecret: 'admin-secret-xyz-123456' });
}

test('normalizeUrl strips trailing slash and rejects non-http', () => {
  assert.equal(normalizeUrl('https://app.example.com/'), 'https://app.example.com');
  assert.equal(normalizeUrl('http://localhost:8000//'), 'http://localhost:8000');
  assert.throws(() => normalizeUrl('ftp://x.com'));
  assert.throws(() => normalizeUrl('not a url'));
});

test('create returns plaintext secrets once and lists masked', () => {
  const store = tmpStore();
  const created = store.create({ name: 'Acme', url: 'https://acme.test/' });
  assert.match(created.jwtSecret, /^[0-9a-f]{64}$/);
  assert.match(created.webhookSecret, /^[0-9a-f]{64}$/);
  assert.equal(created.url, 'https://acme.test');

  const listed = store.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'Acme');
  assert.equal('jwtSecret' in listed[0], false);
  assert.equal('webhookSecret' in listed[0], false);
});

test('secrets are encrypted at rest', () => {
  const store = tmpStore();
  const created = store.create({ name: 'Acme', url: 'https://acme.test' });
  const raw = fs.readFileSync(store.file, 'utf8');
  assert.equal(raw.includes(created.jwtSecret), false);
  assert.equal(raw.includes(created.webhookSecret), false);
});

test('all() returns decrypted secrets for routing', () => {
  const store = tmpStore();
  const created = store.create({ name: 'Acme', url: 'https://acme.test' });
  const all = store.all();
  assert.equal(all[0].jwtSecret, created.jwtSecret);
  assert.equal(all[0].webhookSecret, created.webhookSecret);
});

test('persists across reopen', () => {
  const store = tmpStore();
  const created = store.create({ name: 'Acme', url: 'https://acme.test' });
  const reopened = new BackendStore({ dataDir: store.dir, adminSecret: 'admin-secret-xyz-123456' });
  assert.equal(reopened.all()[0].jwtSecret, created.jwtSecret);
});

test('update, regenerate and remove', () => {
  const store = tmpStore();
  const a = store.create({ name: 'A', url: 'https://a.test' });
  store.update(a.id, { name: 'A2', url: 'https://a2.test/' });
  assert.equal(store.list()[0].name, 'A2');
  assert.equal(store.all()[0].url, 'https://a2.test');

  const regen = store.regenerate(a.id);
  assert.notEqual(regen.jwtSecret, a.jwtSecret);
  assert.equal(store.all()[0].jwtSecret, regen.jwtSecret);

  store.remove(a.id);
  assert.equal(store.list().length, 0);
});

test('corrupt file refuses to load', () => {
  const store = tmpStore();
  store.create({ name: 'A', url: 'https://a.test' });
  fs.writeFileSync(store.file, '{ not valid json');
  assert.throws(() => new BackendStore({ dataDir: store.dir, adminSecret: 'admin-secret-xyz-123456' }));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/store.test.js`
Expected: FAIL — cannot find module `../src/store.js`.

- [ ] **Step 3: Write the implementation**

Create `src/store.js`:

```js
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { encrypt, decrypt, deriveKey, generateSecret } from './crypto.js';

export function normalizeUrl(url) {
  const u = new URL(url); // throws on invalid
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('URL must use http or https');
  }
  return url.replace(/\/+$/, '');
}

export class BackendStore {
  constructor({ dataDir, adminSecret }) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'backends.json');
    this.key = deriveKey(adminSecret);
    this.records = [];
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.file)) {
      this.records = [];
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); // throws on corrupt JSON
    // Fail fast if anything can't be decrypted (wrong key / tampered).
    for (const r of raw) {
      decrypt(r.jwtSecretEnc, this.key);
      decrypt(r.webhookSecretEnc, this.key);
    }
    this.records = raw;
  }

  _persist() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  list() {
    return this.records.map(({ jwtSecretEnc, webhookSecretEnc, ...pub }) => pub);
  }

  all() {
    return this.records.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      jwtSecret: decrypt(r.jwtSecretEnc, this.key),
      webhookSecret: decrypt(r.webhookSecretEnc, this.key),
    }));
  }

  create({ name, url }) {
    const cleanUrl = normalizeUrl(url);
    const jwtSecret = generateSecret();
    const webhookSecret = generateSecret();
    const rec = {
      id: crypto.randomUUID(),
      name: String(name).trim(),
      url: cleanUrl,
      createdAt: new Date().toISOString(),
      jwtSecretEnc: encrypt(jwtSecret, this.key),
      webhookSecretEnc: encrypt(webhookSecret, this.key),
    };
    this.records.push(rec);
    this._persist();
    return { id: rec.id, name: rec.name, url: rec.url, jwtSecret, webhookSecret };
  }

  update(id, patch) {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) throw new Error('Backend not found');
    if (patch.name != null) rec.name = String(patch.name).trim();
    if (patch.url != null) rec.url = normalizeUrl(patch.url);
    this._persist();
    return this.list().find((r) => r.id === id);
  }

  regenerate(id) {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) throw new Error('Backend not found');
    const jwtSecret = generateSecret();
    const webhookSecret = generateSecret();
    rec.jwtSecretEnc = encrypt(jwtSecret, this.key);
    rec.webhookSecretEnc = encrypt(webhookSecret, this.key);
    this._persist();
    return { id, name: rec.name, url: rec.url, jwtSecret, webhookSecret };
  }

  remove(id) {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    if (this.records.length === before) throw new Error('Backend not found');
    this._persist();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/store.test.js`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/store.js test/store.test.js
git commit -m "feat: add encrypted BackendStore with CRUD + URL normalization"
```

---

## Task 4: Config loader

**Files:**
- Create: `src/config.js`
- Test: `test/config.test.js`

- [ ] **Step 1: Write the failing test**

Create `test/config.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

test('admin-only config enables admin', () => {
  const c = loadConfig({ ADMIN_SECRET: 'x'.repeat(32) });
  assert.equal(c.adminEnabled, true);
  assert.equal(c.legacy, null);
});

test('legacy-only config disables admin but provides legacy backend', () => {
  const c = loadConfig({
    LARAVEL_INTERNAL_URL: 'https://app.test/',
    JWT_SECRET: 'j'.repeat(32),
    WEBHOOK_SECRET: 'w'.repeat(32),
  });
  assert.equal(c.adminEnabled, false);
  assert.equal(c.legacy.url, 'https://app.test');
  assert.equal(c.legacy.jwtSecret, 'j'.repeat(32));
});

test('neither admin nor legacy throws', () => {
  assert.throws(() => loadConfig({}), /ADMIN_SECRET/);
});

test('partial legacy (missing webhook) is ignored', () => {
  assert.throws(() => loadConfig({
    LARAVEL_INTERNAL_URL: 'https://app.test',
    JWT_SECRET: 'j'.repeat(32),
  }), /ADMIN_SECRET/);
});

test('honors PORT, DATA_DIR, STORE_DEBOUNCE_MS', () => {
  const c = loadConfig({ ADMIN_SECRET: 'x'.repeat(32), PORT: '9000', DATA_DIR: '/tmp/d', STORE_DEBOUNCE_MS: '500' });
  assert.equal(c.port, 9000);
  assert.equal(c.dataDir, '/tmp/d');
  assert.equal(c.storeDebounce, 500);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/config.test.js`
Expected: FAIL — cannot find module `../src/config.js`.

- [ ] **Step 3: Write the implementation**

Create `src/config.js`:

```js
export function loadConfig(env = process.env) {
  const port = Number(env.PORT || 1234);
  const adminSecret = env.ADMIN_SECRET || '';
  const dataDir = env.DATA_DIR || 'data';
  const storeDebounce = Number(env.STORE_DEBOUNCE_MS || 2000);

  const legacyUrl = (env.LARAVEL_INTERNAL_URL || '').replace(/\/+$/, '');
  const legacy = legacyUrl && env.JWT_SECRET && env.WEBHOOK_SECRET
    ? {
        id: 'legacy',
        name: 'Default (.env)',
        url: legacyUrl,
        jwtSecret: env.JWT_SECRET,
        webhookSecret: env.WEBHOOK_SECRET,
      }
    : null;

  if (!adminSecret && !legacy) {
    throw new Error(
      'Set ADMIN_SECRET to enable the admin UI, or provide legacy ' +
        'LARAVEL_INTERNAL_URL + JWT_SECRET + WEBHOOK_SECRET.',
    );
  }

  return {
    port,
    adminSecret,
    adminEnabled: Boolean(adminSecret),
    dataDir,
    storeDebounce,
    legacy,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/config.test.js`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/config.js test/config.test.js
git commit -m "feat: add config loader with legacy-backend compatibility"
```

---

## Task 5: HTTP utilities + views

**Files:**
- Create: `src/http-util.js`
- Create: `src/views.js`

> No dedicated test file — these are exercised end-to-end in Task 6's admin-router tests. Keep them tiny.

- [ ] **Step 1: Write the HTTP helpers**

Create `src/http-util.js`:

```js
export function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function readBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function parseForm(body) {
  const params = new URLSearchParams(body);
  return Object.fromEntries(params.entries());
}

export function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

export function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

export function redirect(res, location, cookie) {
  const headers = { Location: location };
  if (cookie) headers['Set-Cookie'] = cookie;
  res.writeHead(302, headers);
  res.end();
}
```

- [ ] **Step 2: Write the views**

Create `src/views.js`:

```js
const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 820px; margin: 6vh auto; padding: 0 20px; }
  h1 { font-size: 22px; } h2 { font-size: 17px; }
  .card { border: 1px solid #8884; border-radius: 12px; padding: 20px; margin: 16px 0; }
  input, button { font: inherit; padding: 9px 12px; border-radius: 8px; border: 1px solid #8886; }
  button { cursor: pointer; background: #2563eb; color: #fff; border: none; }
  button.danger { background: #dc2626; } button.ghost { background: #8883; color: inherit; }
  label { display: block; margin: 10px 0 4px; font-weight: 600; }
  input[type=text], input[type=url], input[type=password] { width: 100%; }
  table { width: 100%; border-collapse: collapse; } td, th { text-align: left; padding: 8px; border-bottom: 1px solid #8883; }
  code { background: #8882; padding: 2px 6px; border-radius: 6px; word-break: break-all; }
  .secret { background: #f59e0b22; border: 1px solid #f59e0b88; padding: 14px; border-radius: 10px; margin: 12px 0; }
  .muted { opacity: .7; font-size: 13px; }
`;

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

export function loginPage({ error } = {}) {
  return page('Sign in · Hocuspocus', `
    <h1>Hocuspocus admin</h1>
    <p class="muted">Real-time collaboration server. Sign in to manage backends.</p>
    <div class="card">
      ${error ? `<p style="color:#dc2626">${escapeHtml(error)}</p>` : ''}
      <form method="post" action="/login">
        <label for="secret">Admin secret</label>
        <input id="secret" name="secret" type="password" autofocus required>
        <p><button type="submit">Sign in</button></p>
      </form>
    </div>`);
}

export function adminDisabledPage() {
  return page('Admin disabled · Hocuspocus', `
    <h1>Admin disabled</h1>
    <div class="card"><p>Set <code>ADMIN_SECRET</code> in the environment to enable
    the admin UI. The server is still serving real-time documents.</p></div>`);
}

export function dashboardPage({ backends, legacy, justCreated } = {}) {
  const rows = backends.map((b) => `
    <tr>
      <td>${escapeHtml(b.name)}<br><span class="muted">${escapeHtml(b.url)}</span></td>
      <td style="white-space:nowrap">
        <form method="post" action="/api/backends/${b.id}/regenerate" style="display:inline">
          <button class="ghost" type="submit">Regenerate secrets</button></form>
        <form method="post" action="/api/backends/${b.id}/delete" style="display:inline"
              onsubmit="return confirm('Delete ${escapeHtml(b.name)}?')">
          <button class="danger" type="submit">Delete</button></form>
      </td>
    </tr>`).join('');

  const legacyRow = legacy
    ? `<tr><td>${escapeHtml(legacy.name)}<br><span class="muted">${escapeHtml(legacy.url)}</span></td>
         <td class="muted">from .env · read-only</td></tr>`
    : '';

  const createdBlock = justCreated
    ? `<div class="secret">
         <strong>Copy these now — shown only once.</strong>
         <p>Backend: <code>${escapeHtml(justCreated.name)}</code> → <code>${escapeHtml(justCreated.url)}</code></p>
         <p>JWT_SECRET<br><code>${justCreated.jwtSecret}</code></p>
         <p>WEBHOOK_SECRET<br><code>${justCreated.webhookSecret}</code></p>
         <p class="muted">Paste these into that app's config.</p>
       </div>`
    : '';

  return page('Backends · Hocuspocus', `
    <h1>Backends</h1>
    <form method="post" action="/logout" style="float:right"><button class="ghost">Sign out</button></form>
    ${createdBlock}
    <div class="card">
      <h2>Registered backends</h2>
      <table><tbody>${legacyRow}${rows || (legacyRow ? '' : '<tr><td class="muted">None yet.</td><td></td></tr>')}</tbody></table>
    </div>
    <div class="card">
      <h2>Add a backend</h2>
      <form method="post" action="/api/backends">
        <label for="name">Name</label>
        <input id="name" name="name" type="text" placeholder="My app" required>
        <label for="url">Internal URL</label>
        <input id="url" name="url" type="url" placeholder="https://app.example.com" required>
        <p><button type="submit">Create &amp; generate secrets</button></p>
      </form>
    </div>`);
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
```

- [ ] **Step 3: Smoke-check the modules import cleanly**

Run: `node -e "import('./src/views.js').then(m => console.log(typeof m.loginPage, typeof m.dashboardPage)); import('./src/http-util.js').then(m => console.log(typeof m.readBody))"`
Expected: prints `function function` and `function`.

- [ ] **Step 4: Commit**

```bash
git add src/http-util.js src/views.js
git commit -m "feat: add HTTP utilities and server-rendered admin views"
```

---

## Task 6: Admin router

**Files:**
- Create: `src/admin-router.js`
- Test: `test/admin-router.test.js`

The router exposes `createAdminRouter({ store, config })` returning an async
`handle(req, res)` that returns `true` if it handled the request, `false`
otherwise. Routes: `GET /`, `POST /login`, `POST /logout`,
`POST /api/backends`, `POST /api/backends/:id/regenerate`,
`POST /api/backends/:id/delete`. `/health` and `/healthz` are handled here too
(public). Forms post urlencoded bodies (so the dashboard works without JS).

- [ ] **Step 1: Write the failing test**

Create `test/admin-router.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BackendStore } from '../src/store.js';
import { createAdminRouter } from '../src/admin-router.js';

const ADMIN_SECRET = 'admin-secret-abcdefgh-12345678';

function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-router-'));
  const store = new BackendStore({ dataDir: dir, adminSecret: ADMIN_SECRET });
  const config = { adminSecret: ADMIN_SECRET, adminEnabled: true, legacy: null };
  const router = createAdminRouter({ store, config });
  const server = http.createServer(async (req, res) => {
    if (!(await router.handle(req, res))) { res.writeHead(404); res.end('nf'); }
  });
  return new Promise((resolve) => {
    server.listen(0, () => resolve({ server, store, port: server.address().port }));
  });
}

function req(port, method, p, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (body) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; headers['Content-Length'] = Buffer.byteLength(body); }
    if (cookie) headers.Cookie = cookie;
    const r = http.request({ port, method, path: p, headers }, (res) => {
      let data = ''; res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

test('health is public', async () => {
  const { server, port } = await startServer();
  const res = await req(port, 'GET', '/health');
  assert.equal(res.status, 200);
  assert.match(res.body, /ok/);
  server.close();
});

test('dashboard requires login', async () => {
  const { server, port } = await startServer();
  const res = await req(port, 'GET', '/');
  assert.equal(res.status, 200);
  assert.match(res.body, /Admin secret/); // login page, not dashboard
  server.close();
});

test('login with wrong secret stays on login', async () => {
  const { server, port } = await startServer();
  const res = await req(port, 'POST', '/login', { body: 'secret=nope' });
  assert.match(res.body, /Admin secret/);
  assert.equal(res.headers['set-cookie'], undefined);
  server.close();
});

test('login → cookie → create backend → appears on dashboard', async () => {
  const { server, port, store } = await startServer();
  const login = await req(port, 'POST', '/login', { body: `secret=${ADMIN_SECRET}` });
  assert.equal(login.status, 302);
  const cookie = login.headers['set-cookie'][0].split(';')[0];

  const create = await req(port, 'POST', '/api/backends', { cookie, body: 'name=Acme&url=https://acme.test/' });
  assert.equal(create.status, 200);
  assert.match(create.body, /Copy these now/);
  assert.equal(store.all().length, 1);

  const dash = await req(port, 'GET', '/', { cookie });
  assert.match(dash.body, /acme\.test/);
  server.close();
});

test('create without cookie is rejected', async () => {
  const { server, port, store } = await startServer();
  const res = await req(port, 'POST', '/api/backends', { body: 'name=X&url=https://x.test' });
  assert.match(res.body, /Admin secret/); // bounced to login
  assert.equal(store.all().length, 0);
  server.close();
});

test('delete removes a backend', async () => {
  const { server, port, store } = await startServer();
  const login = await req(port, 'POST', '/login', { body: `secret=${ADMIN_SECRET}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  await req(port, 'POST', '/api/backends', { cookie, body: 'name=Acme&url=https://acme.test' });
  const id = store.list()[0].id;
  const del = await req(port, 'POST', `/api/backends/${id}/delete`, { cookie, body: '' });
  assert.equal(del.status, 302);
  assert.equal(store.all().length, 0);
  server.close();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/admin-router.test.js`
Expected: FAIL — cannot find module `../src/admin-router.js`.

- [ ] **Step 3: Write the implementation**

Create `src/admin-router.js`:

```js
import { issueSession, verifySession } from './session.js';
import { constantTimeEqual } from './crypto.js';
import { loginPage, dashboardPage, adminDisabledPage } from './views.js';
import { parseCookies, readBody, parseForm, sendHtml, sendJson, redirect } from './http-util.js';

const COOKIE = 'hp_session';
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 8;

export function createAdminRouter({ store, config }) {
  const attempts = new Map(); // ip -> { count, resetAt }

  function rateLimited(ip, now = Date.now()) {
    const e = attempts.get(ip);
    if (!e || now > e.resetAt) { attempts.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS }); return false; }
    e.count += 1;
    return e.count > RATE_MAX;
  }

  function isAuthed(req) {
    if (!config.adminEnabled) return false;
    const token = parseCookies(req)[COOKIE];
    return verifySession(token, config.adminSecret);
  }

  function renderDashboard(res, status, justCreated) {
    sendHtml(res, status, dashboardPage({ backends: store.list(), legacy: config.legacy, justCreated }));
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const ip = req.socket.remoteAddress || 'unknown';

    if (p === '/health' || p === '/healthz') { sendJson(res, 200, { status: 'ok' }); return true; }

    if (!config.adminEnabled) {
      if (p === '/' ) { sendHtml(res, 200, adminDisabledPage()); return true; }
      return false;
    }

    if (p === '/' && req.method === 'GET') {
      if (isAuthed(req)) renderDashboard(res, 200);
      else sendHtml(res, 200, loginPage());
      return true;
    }

    if (p === '/login' && req.method === 'POST') {
      if (rateLimited(ip)) { sendHtml(res, 429, loginPage({ error: 'Too many attempts. Wait a minute.' })); return true; }
      const { secret } = parseForm(await readBody(req));
      if (secret && constantTimeEqual(secret, config.adminSecret)) {
        const cookie = `${COOKIE}=${issueSession(config.adminSecret)}; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=43200`;
        redirect(res, '/', cookie);
      } else {
        sendHtml(res, 401, loginPage({ error: 'Wrong secret.' }));
      }
      return true;
    }

    if (p === '/logout' && req.method === 'POST') {
      redirect(res, '/', `${COOKIE}=; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=0`);
      return true;
    }

    // Everything below requires auth.
    if (p.startsWith('/api/')) {
      if (!isAuthed(req)) { sendHtml(res, 401, loginPage({ error: 'Please sign in.' })); return true; }

      if (p === '/api/backends' && req.method === 'POST') {
        const { name, url: backendUrl } = parseForm(await readBody(req));
        try {
          const created = store.create({ name, url: backendUrl });
          renderDashboard(res, 200, created);
        } catch (e) {
          sendHtml(res, 400, dashboardPage({ backends: store.list(), legacy: config.legacy, error: e.message }));
        }
        return true;
      }

      const regen = p.match(/^\/api\/backends\/([^/]+)\/regenerate$/);
      if (regen && req.method === 'POST') {
        try { renderDashboard(res, 200, store.regenerate(regen[1])); }
        catch { redirect(res, '/'); }
        return true;
      }

      const del = p.match(/^\/api\/backends\/([^/]+)\/delete$/);
      if (del && req.method === 'POST') {
        try { store.remove(del[1]); } catch { /* already gone */ }
        redirect(res, '/');
        return true;
      }

      sendJson(res, 404, { error: 'Not found' });
      return true;
    }

    return false; // not an admin route → let Hocuspocus handle it
  }

  return { handle };
}
```

> Note: `dashboardPage` ignores an unknown `error` field, so the 400 branch
> degrades gracefully. The happy paths are covered by tests.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/admin-router.test.js`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add src/admin-router.js test/admin-router.test.js
git commit -m "feat: add login-gated admin router with backends CRUD"
```

---

## Task 7: Hocuspocus builder with backend routing

**Files:**
- Create: `src/hocuspocus.js`
- Test: `test/hocuspocus-routing.test.js`

Extract a pure helper `resolveBackend({ token, documentName, backends })` that
returns the matching backend (or null) so routing is unit-testable without
sockets. `buildServer` wires it into `onAuthenticate`/`onLoadDocument`/
`onStoreDocument`, plus a `docBackend` Map so stores target the same backend the
connection authenticated against.

- [ ] **Step 1: Write the failing test**

Create `test/hocuspocus-routing.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { resolveBackend } from '../src/hocuspocus.js';

const backends = [
  { id: 'a', name: 'A', url: 'https://a.test', jwtSecret: 'a'.repeat(40), webhookSecret: 'wa' },
  { id: 'b', name: 'B', url: 'https://b.test', jwtSecret: 'b'.repeat(40), webhookSecret: 'wb' },
];

test('token signed by backend A resolves to A', () => {
  const token = jwt.sign({ doc: '42', sub: 'u1', perm: 'edit' }, backends[0].jwtSecret);
  const r = resolveBackend({ token, documentName: 'doc:42', backends });
  assert.equal(r.backend.id, 'a');
  assert.equal(r.claims.sub, 'u1');
});

test('token signed by backend B resolves to B', () => {
  const token = jwt.sign({ doc: '7', sub: 'u2', perm: 'view' }, backends[1].jwtSecret);
  const r = resolveBackend({ token, documentName: 'doc:7', backends });
  assert.equal(r.backend.id, 'b');
});

test('doc claim mismatch is rejected', () => {
  const token = jwt.sign({ doc: '42', sub: 'u1', perm: 'edit' }, backends[0].jwtSecret);
  assert.equal(resolveBackend({ token, documentName: 'doc:99', backends }), null);
});

test('unknown secret is rejected', () => {
  const token = jwt.sign({ doc: '42', sub: 'u1', perm: 'edit' }, 'c'.repeat(40));
  assert.equal(resolveBackend({ token, documentName: 'doc:42', backends }), null);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/hocuspocus-routing.test.js`
Expected: FAIL — `resolveBackend` is not exported / module missing.

- [ ] **Step 3: Write the implementation**

Create `src/hocuspocus.js`:

```js
import { Hocuspocus } from '@hocuspocus/server';
import jwt from 'jsonwebtoken';
import * as Y from 'yjs';
import { ServerBlockNoteEditor } from '@blocknote/server-util';

const serverEditor = ServerBlockNoteEditor.create();
const log = (...a) => console.log(`[hocuspocus ${new Date().toISOString()}]`, ...a);

function docId(name) {
  return name.split(':')[1];
}

// Try each backend's secret; the one that verifies AND matches the doc wins.
export function resolveBackend({ token, documentName, backends }) {
  for (const backend of backends) {
    try {
      const claims = jwt.verify(token, backend.jwtSecret);
      if (`doc:${claims.doc}` === documentName) {
        return { backend, claims };
      }
    } catch {
      // wrong secret for this backend — keep trying
    }
  }
  return null;
}

async function fetchWithRetry(url, options, tries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastError = e;
    }
    if (attempt < tries) await new Promise((r) => setTimeout(r, 250 * attempt));
  }
  throw lastError;
}

export function buildServer({ store, config }) {
  // Resolve the live backend set: dynamic (from store) + optional legacy.
  function backends() {
    const dynamic = config.adminEnabled ? store.all() : [];
    return config.legacy ? [...dynamic, config.legacy] : dynamic;
  }

  const docBackend = new Map(); // documentName -> backend (for stores)

  const server = new Hocuspocus({
    port: config.port,
    debounce: config.storeDebounce,

    async onAuthenticate({ token, documentName, connection }) {
      const resolved = resolveBackend({ token, documentName, backends: backends() });
      if (!resolved) throw new Error('Invalid token');
      if (resolved.claims.perm === 'view') connection.readOnly = true;
      docBackend.set(documentName, resolved.backend);
      return { userId: resolved.claims.sub, permission: resolved.claims.perm, backendId: resolved.backend.id };
    },

    async onLoadDocument({ documentName, document }) {
      const backend = docBackend.get(documentName);
      if (!backend) throw new Error('No backend for document');
      const res = await fetchWithRetry(
        `${backend.url}/internal/docs/${docId(documentName)}/state`,
        { headers: { Authorization: `Bearer ${backend.webhookSecret}`, Accept: 'application/json' } },
      );
      const { ydoc_blob } = await res.json();
      if (ydoc_blob) Y.applyUpdate(document, new Uint8Array(Buffer.from(ydoc_blob, 'base64')));
      return document;
    },

    async onStoreDocument({ documentName, document }) {
      const backend = docBackend.get(documentName);
      if (!backend) throw new Error('No backend for document');

      const ydoc_blob = Buffer.from(Y.encodeStateAsUpdate(document)).toString('base64');
      let blocknote_json = null;
      let text_excerpt = null;
      try {
        const blocks = await serverEditor.yXmlFragmentToBlocks(document.getXmlFragment('document-store'));
        blocknote_json = blocks;
        text_excerpt = (await serverEditor.blocksToMarkdownLossy(blocks)).slice(0, 5000);
      } catch {
        // projection is best-effort
      }

      await fetchWithRetry(`${backend.url}/internal/docs/${docId(documentName)}/state`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${backend.webhookSecret}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ ydoc_blob, blocknote_json, text_excerpt }),
      });
    },

    async onDisconnect({ documentName, clientsCount }) {
      if (clientsCount === 0) docBackend.delete(documentName);
    },
  });

  return { server, log };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/hocuspocus-routing.test.js`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/hocuspocus.js test/hocuspocus-routing.test.js
git commit -m "feat: add backend-resolving Hocuspocus builder"
```

---

## Task 8: Wire it all together in server.js

**Files:**
- Modify: `server.js` (full rewrite)

- [ ] **Step 1: Rewrite `server.js`**

Replace the entire contents of `server.js` with:

```js
import { loadConfig } from './src/config.js';
import { BackendStore } from './src/store.js';
import { createAdminRouter } from './src/admin-router.js';
import { buildServer } from './src/hocuspocus.js';

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(`[hocuspocus] ${e.message}`);
  process.exit(1);
}

// Store only matters when the admin UI is enabled.
let store = null;
if (config.adminEnabled) {
  try {
    store = new BackendStore({ dataDir: config.dataDir, adminSecret: config.adminSecret });
  } catch (e) {
    console.error(`[hocuspocus] failed to load backend store: ${e.message}`);
    process.exit(1);
  }
}

const adminRouter = createAdminRouter({ store, config });
const { server, log } = buildServer({ store, config });

// Route plain-HTTP requests to the admin router; let WS upgrades fall through.
server.configuration.onRequest = async ({ request, response }) => {
  const handled = await adminRouter.handle(request, response);
  if (!handled) throw new Error('not handled');
};

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} — flushing open documents…`);
  try {
    await server.destroy();
  } catch (e) {
    console.error('[hocuspocus] shutdown error', e);
  }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen();
const count = (config.adminEnabled ? store.all().length : 0) + (config.legacy ? 1 : 0);
log(`listening on :${config.port} — admin ${config.adminEnabled ? 'enabled' : 'disabled'}, ${count} backend(s)`);
```

> If `server.configuration.onRequest` is not the supported way to set the hook on
> your installed `@hocuspocus/server` version, pass the hook directly in
> `buildServer`'s `new Hocuspocus({ ... onRequest })` config instead and have
> `buildServer` accept `adminRouter` as a parameter. Verify against the installed
> version in Step 2.

- [ ] **Step 2: Verify the onRequest wiring against the installed version**

Run: `node -e "import('@hocuspocus/server').then(m => { const s = new m.Hocuspocus({}); console.log('has configuration:', !!s.configuration); })"`
Expected: prints `has configuration: true`. If it errors or prints false, switch
to the alternative in the note above: change `buildServer({ store, config })` to
`buildServer({ store, config, adminRouter })` and inside `new Hocuspocus({...})`
add:
```js
async onRequest({ request, response }) {
  const handled = await adminRouter.handle(request, response);
  if (!handled) throw new Error('not handled');
},
```
then remove the `server.configuration.onRequest = ...` block from `server.js`.

- [ ] **Step 3: Run the full test suite**

Run: `node --test`
Expected: PASS — all suites (crypto, session, store, config, admin-router, hocuspocus-routing) green.

- [ ] **Step 4: Manual boot smoke test (admin enabled)**

Run:
```bash
ADMIN_SECRET=$(node -e "console.log('x'.repeat(40))") DATA_DIR=$(mktemp -d) PORT=4555 node server.js &
sleep 1
curl -s localhost:4555/health
curl -s localhost:4555/ | grep -o 'Admin secret'
kill %1
```
Expected: `{"status":"ok"}` then `Admin secret`.

- [ ] **Step 5: Manual boot smoke test (legacy only, admin disabled)**

Run:
```bash
LARAVEL_INTERNAL_URL=https://app.test JWT_SECRET=$(node -e "console.log('j'.repeat(40))") WEBHOOK_SECRET=$(node -e "console.log('w'.repeat(40))") PORT=4556 node server.js &
sleep 1
curl -s localhost:4556/health
curl -s localhost:4556/ | grep -o 'Admin disabled'
kill %1
```
Expected: `{"status":"ok"}` then `Admin disabled`.

- [ ] **Step 6: Commit**

```bash
git add server.js
git commit -m "feat: wire admin router + multi-backend routing into server"
```

---

## Task 9: Config files + docs

**Files:**
- Modify: `.gitignore`
- Modify: `.env.example`
- Modify: `README.md`

- [ ] **Step 1: Ignore the data dir**

Append to `.gitignore`:

```
data/
```

- [ ] **Step 2: Update `.env.example`**

Replace `.env.example` with:

```bash
# ── Hocuspocus real-time docs server ────────────────────────────────────────
# Copy to .env for local runs. On xCloud, set these in the app's Environment.

# Port. xCloud injects this automatically — only set it for local runs.
PORT=1234

# ── Admin UI (recommended) ──────────────────────────────────────────────────
# The single login secret for the admin page. Set this to enable the web UI
# where you register backends. Use a long random value (>= 32 chars).
# Generate:  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
ADMIN_SECRET=

# Where the encrypted backends file is stored (default: ./data).
# DATA_DIR=data

# ── Legacy single-backend mode (optional) ───────────────────────────────────
# If you set these three, that backend works without the admin UI (back-compat).
# Leave them blank if you use the admin UI instead.
# LARAVEL_INTERNAL_URL=
# JWT_SECRET=
# WEBHOOK_SECRET=

# Optional: ms to wait after edits stop before saving back (default 2000).
STORE_DEBOUNCE_MS=2000
```

- [ ] **Step 3: Update the README**

In `README.md`, replace the "Configuration" section and add an "Admin UI" section
documenting:
- `ADMIN_SECRET` is now the one required var for the web UI.
- Visit the site root, log in with `ADMIN_SECRET`, click **Add backend**, enter a
  name + internal URL, copy the generated `JWT_SECRET` / `WEBHOOK_SECRET` into
  that app's config.
- One deployment now serves many backends.
- Legacy `.env` mode still works (document the three optional vars).
- Note the encrypted store at `DATA_DIR/backends.json` — back it up; losing
  `ADMIN_SECRET` makes stored secrets unrecoverable (regenerate per backend).

Use this replacement block for the Configuration table:

```markdown
## Configuration

| Var | Required | What |
|---|---|---|
| `PORT` | no | Listen port. **xCloud sets this automatically.** |
| `ADMIN_SECRET` | yes* | Login secret for the admin UI (≥ 32 chars). Enables registering backends in the browser. |
| `DATA_DIR` | no | Where the encrypted backends file lives (default `./data`). |
| `LARAVEL_INTERNAL_URL` | no | Legacy single-backend URL. |
| `JWT_SECRET` | no | Legacy single-backend JWT secret. |
| `WEBHOOK_SECRET` | no | Legacy single-backend webhook secret. |

\* Required unless you run legacy single-backend mode (all three legacy vars set).
```

- [ ] **Step 4: Verify nothing is tracked that shouldn't be**

Run: `git status --porcelain && git check-ignore data/ || echo "data/ not yet present (ok)"`
Expected: `.gitignore`, `.env.example`, `README.md` shown as modified; no `data/` file staged.

- [ ] **Step 5: Commit**

```bash
git add .gitignore .env.example README.md
git commit -m "docs: document admin UI + multi-backend config"
```

---

## Final verification

- [ ] **Run the whole suite once more**

Run: `node --test`
Expected: all tests PASS.

- [ ] **Confirm no secrets or data dir are tracked**

Run: `git ls-files | grep -E "^(data/|\.env$)" && echo "LEAK" || echo "clean"`
Expected: `clean`.

---

## Self-Review Notes (author)

- **Spec coverage:** admin gate (Tasks 2,6) ✓; backend management/auto-gen secrets (Tasks 3,6) ✓; secure encrypted storage (Tasks 1,3) ✓; routing by JWT secret (Task 7) ✓; backward-compat legacy backend (Tasks 4,7,8) ✓; good-looking root page (Task 5) ✓; tests (every task) ✓.
- **Naming consistency:** `BackendStore` methods (`list`/`all`/`create`/`update`/`regenerate`/`remove`), `resolveBackend({token,documentName,backends})`, `createAdminRouter({store,config})`, `buildServer({store,config})`, cookie name `hp_session` — used identically across tasks.
- **Known risk:** the `onRequest` wiring (Task 8) depends on the installed Hocuspocus API; Step 2 verifies and provides the fallback path.
