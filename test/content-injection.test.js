import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { resolveBackendByWebhookSecret, buildServer } from '../src/hocuspocus.js';
import { createAdminRouter } from '../src/admin-router.js';

const WEBHOOK = 'wh-secret-test';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

// A stand-in for the Laravel app's /internal/docs/{id}/state endpoints:
// serves an empty document on load and captures every store.
function startFakeBackend() {
  const stores = [];
  const blobs = new Map(); // id -> last persisted ydoc_blob (so loads see prior content)
  const server = http.createServer((req, res) => {
    const id = (req.url.match(/\/internal\/docs\/(\d+)\/state/) || [])[1];
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ydoc_blob: blobs.get(id) ?? null }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (parsed.ydoc_blob) blobs.set(id, parsed.ydoc_blob);
        stores.push({ id, ...parsed });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, stores };
}

async function setup() {
  const backendPort = await freePort();
  const fake = startFakeBackend();
  await new Promise((r) => fake.server.listen(backendPort, '127.0.0.1', r));

  const port = await freePort();
  const config = {
    port,
    adminEnabled: false,
    adminSecret: '',
    dataDir: 'data',
    storeDebounce: 50,
    legacy: {
      id: 'legacy',
      name: 'L',
      url: `http://127.0.0.1:${backendPort}`,
      jwtSecret: 'j'.repeat(40),
      webhookSecret: WEBHOOK,
    },
  };
  const adminRouter = createAdminRouter({ store: null, config });
  const { server } = buildServer({ store: null, config, adminRouter });
  await server.listen();

  const post = (id, markdown, bearer = WEBHOOK) =>
    fetch(`http://127.0.0.1:${port}/documents/${id}/content`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown }),
    });

  const teardown = async () => {
    await server.destroy();
    await new Promise((r) => fake.server.close(r));
  };

  return { fake, post, teardown };
}

const backends = [
  { id: 'a', name: 'A', url: 'https://a.test', jwtSecret: 'ja'.repeat(20), webhookSecret: 'secret-a' },
  { id: 'b', name: 'B', url: 'https://b.test', jwtSecret: 'jb'.repeat(20), webhookSecret: 'secret-b' },
];

test('matching webhook secret resolves to the right backend', () => {
  assert.equal(resolveBackendByWebhookSecret('secret-b', backends)?.id, 'b');
  assert.equal(resolveBackendByWebhookSecret('secret-a', backends)?.id, 'a');
});

test('unknown webhook secret resolves to null', () => {
  assert.equal(resolveBackendByWebhookSecret('nope', backends), null);
});

test('empty webhook secret resolves to null', () => {
  assert.equal(resolveBackendByWebhookSecret('', backends), null);
});

test('absent webhook secret resolves to null', () => {
  assert.equal(resolveBackendByWebhookSecret(undefined, backends), null);
});

test('POST /documents/:id/content injects markdown and persists via the backend', async () => {
  const { fake, post, teardown } = await setup();
  try {
    const res = await post('42', '# Hello world');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });

    await waitFor(() => fake.stores.some((s) => s.id === '42'));
    const stored = fake.stores.find((s) => s.id === '42');
    assert.ok(stored.ydoc_blob, 'persisted a ydoc blob');
    assert.match(stored.text_excerpt || '', /Hello world/);
  } finally {
    await teardown();
  }
});

test('POST /documents/:id/content with a wrong bearer returns 401 and does not persist', async () => {
  const { fake, post, teardown } = await setup();
  try {
    const res = await post('42', '# Nope', 'wrong-secret');
    assert.equal(res.status, 401);
    assert.equal((await res.json()).ok, false);
    // Give any erroneous store a chance to arrive, then assert none did.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fake.stores.length, 0);
  } finally {
    await teardown();
  }
});

test('re-injecting replaces the body rather than appending', async () => {
  const { fake, post, teardown } = await setup();
  try {
    let res = await post('7', '# First content');
    assert.equal(res.status, 200);
    await waitFor(() => fake.stores.some((s) => s.id === '7'));

    res = await post('7', '# Second content');
    assert.equal(res.status, 200);
    await waitFor(() => fake.stores.filter((s) => s.id === '7').length >= 2);

    const latest = fake.stores.filter((s) => s.id === '7').at(-1);
    assert.match(latest.text_excerpt || '', /Second content/);
    assert.doesNotMatch(latest.text_excerpt || '', /First content/);
  } finally {
    await teardown();
  }
});
