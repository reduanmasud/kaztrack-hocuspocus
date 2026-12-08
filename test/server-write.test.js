// The whole server with real editor clients: MCP writes, and what happens to
// people's edits around them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import * as Y from 'yjs';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { buildServer } from '../src/hocuspocus.js';
import { createAdminRouter } from '../src/admin-router.js';

const editor = ServerBlockNoteEditor.create();
const SEED = '## Alice\n\nalice goal\n\n## Bob\n\nbob goal';

const listen = (server, port) => new Promise((r) => server.listen(port, '127.0.0.1', r));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, what, timeoutMs = 4000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await pause(20);
  }
}

const fragmentOf = (doc) => doc.getXmlFragment('document-store');
const markdownOf = (doc) => (fragmentOf(doc).length ? editor.blocksToMarkdownLossy(editor.yXmlFragmentToBlocks(fragmentOf(doc))) : '');

// A stand-in for one KazTrack app: keeps each document's state and every save.
async function fakeApp(name) {
  const blobs = new Map();
  const saves = [];
  const app = { down: {} }; // e.g. down.POST = true makes saves fail
  const server = http.createServer((req, res) => {
    const id = req.url.match(/\/internal\/docs\/(\d+)\/state/)?.[1];
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (app.down[req.method]) {
        res.writeHead(500);
        res.end();
        return;
      }
      if (req.method === 'POST') {
        const save = JSON.parse(body);
        blobs.set(id, save.ydoc_blob);
        saves.push({ id, text: save.text_excerpt ?? '' });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ydoc_blob: blobs.get(id) ?? null }));
    });
  });
  const port = await freePort();
  await listen(server, port);
  const backend = {
    id: name,
    name,
    url: `http://127.0.0.1:${port}`,
    jwtSecret: `${name}-jwt`.repeat(8),
    webhookSecret: `${name}-webhook`,
  };
  const saved = (docId) => saves.filter((s) => s.id === String(docId)).at(-1)?.text ?? '';
  Object.assign(app, { server, backend, saves, saved });
  return app;
}

async function setup(t, { storeDebounce = 50 } = {}) {
  const [a, b] = [await fakeApp('a'), await fakeApp('b')];
  const port = await freePort();
  const config = { port, adminEnabled: true, adminSecret: 'x'.repeat(40), storeDebounce, legacy: null, saveRetryMs: 200 };
  const store = { all: () => [a.backend, b.backend] };
  const adminRouter = createAdminRouter({ store: null, config: { ...config, adminEnabled: false } });
  const { server, writer, close } = buildServer({ store, config, adminRouter });
  server.configure({ quiet: true });
  await server.listen();

  const clients = [];
  let destroyed = false;
  const destroy = async () => {
    if (destroyed) return;
    destroyed = true;
    await Promise.race([server.destroy(), pause(3000)]);
  };
  t.after(async () => {
    clients.forEach((c) => c.destroy());
    await destroy();
    server.documents.forEach((document) => document.destroy());
    for (const app of [a, b]) {
      app.server.closeAllConnections();
      app.server.close();
    }
  });

  const write = async (app, docId, markdown, extra = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/documents/${docId}/content`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${app.backend.webhookSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown, ...extra }),
    });
    return { status: res.status, body: await res.json() };
  };

  const open = async (app, docId) => {
    const document = new Y.Doc();
    let synced = false;
    let refused = false;
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${port}`,
      name: `doc:${docId}`,
      document,
      token: jwt.sign({ doc: docId, perm: 'edit', sub: 1 }, app.backend.jwtSecret),
      WebSocketPolyfill: WebSocket,
      onSynced: () => { synced = true; },
      onAuthenticationFailed: () => { refused = true; },
    });
    let open = true;
    const client = {
      document,
      provider,
      get refused() { return refused; },
      async type(text) {
        const scratch = new Y.Doc().getXmlFragment('s');
        editor.blocksToYXmlFragment(await editor.tryParseMarkdownToBlocks(text), scratch);
        const group = fragmentOf(document).get(0);
        group.insert(group.length, scratch.get(0).toArray().map((n) => n.clone()));
        const onServer = () => markdownOf(server.documents.get(`doc:${docId}`));
        await waitFor(async () => (await onServer()).includes(text), 'the server to receive the typing');
      },
      destroy() {
        if (!open) return;
        open = false;
        provider.destroy();
        // The provider leaves its own socket running.
        provider.configuration.websocketProvider.destroy();
      },
    };
    clients.push(client);
    await waitFor(() => synced || refused, 'the client to sync or be refused');
    return client;
  };

  return { a, b, server, writer, write, open, destroy, close };
}

test('append keeps what is already in the document', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const res = await h.write(h.a, 1, 'added line', { mode: 'append' });
  assert.equal(res.status, 200);
  assert.match(h.a.saved(1), /alice goal[\s\S]*bob goal[\s\S]*added line/);
});

test('a section write changes only that section', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  await h.write(h.a, 1, 'new alice', { mode: 'replace', section: 'Alice' });
  assert.match(h.a.saved(1), /Alice[\s\S]*new alice[\s\S]*Bob[\s\S]*bob goal/);
  assert.doesNotMatch(h.a.saved(1), /alice goal/);
});

test('an unknown section or mode is refused and nothing changes', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const before = h.a.saved(1);
  assert.equal((await h.write(h.a, 1, 'x', { mode: 'append', section: 'Nobody' })).status, 422);
  assert.equal((await h.write(h.a, 1, 'x', { mode: 'overwrite' })).status, 422);
  assert.equal(h.a.saved(1), before);
});

test('people watching see a named cursor and never a blank or half-saved document', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  const cursors = new Set();
  person.provider.awareness.on('change', () => {
    for (const state of person.provider.awareness.getStates().values()) {
      if (state.user) cursors.add(state.user.name);
    }
  });
  const lengths = [];
  person.document.on('update', () => lengths.push(fragmentOf(person.document).get(0)?.length ?? 0));
  const savesBefore = h.a.saves.length;

  await h.write(h.a, 1, 'one two three four five six seven eight', { mode: 'append', author: 'Sam' });

  assert.deepEqual([...cursors], ['Sam (AI)']);
  assert.ok(lengths.length > 1, 'typed in steps');
  assert.ok(lengths.every((n) => n >= 4), `document shrank: ${lengths}`);
  assert.ok(h.a.saves.slice(savesBefore).every((s) => s.text.includes('seven eight')), 'only the finished text is saved');
});

test('typing then closing the tab at once is still saved', async (t) => {
  const h = await setup(t, { storeDebounce: 5000 });
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  await person.type('typed just before closing');
  person.destroy();
  await waitFor(() => h.a.saved(1).includes('typed just before closing'), 'the save', 2000);
});

test('shutting down saves what people have just typed', async (t) => {
  const h = await setup(t, { storeDebounce: 5000 });
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  await person.type('typed just before the restart');
  await h.destroy();
  assert.match(h.a.saved(1), /typed just before the restart/);
});

test('a write is saved even if the last person leaves while it is being typed', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const writing = h.write(h.a, 1, words, { mode: 'append' });
  await waitFor(async () => (await markdownOf(person.document)).includes('word0'), 'typing to start');
  person.destroy();
  assert.equal((await writing).status, 200);
  assert.match(h.a.saved(1), /alice goal[\s\S]*word29/);
});

test('shutting down finishes a write that is being typed', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const writing = h.write(h.a, 1, words, { mode: 'append' });
  await waitFor(async () => (await markdownOf(person.document)).includes('word0'), 'typing to start');
  h.writer.hurry();
  await h.destroy();
  assert.equal((await writing).status, 200);
  assert.match(h.a.saved(1), /word59/);
});

test('a write cannot reach another app\'s open document with the same id', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  const res = await h.write(h.b, 1, 'from app b', { mode: 'append' });
  assert.equal(res.status, 422);
  assert.equal(h.b.saves.length, 0);
  assert.doesNotMatch(await markdownOf(person.document), /from app b/);
});

test('two writes at once to a closed document both land', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const results = await Promise.all([
    h.write(h.a, 1, 'first at once', { mode: 'append' }),
    h.write(h.a, 1, 'second at once', { mode: 'append' }),
  ]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.match(h.a.saved(1), /first at once[\s\S]*second at once/);
});

test('two apps writing the same id at once never mix or lose their mapping', async (t) => {
  const h = await setup(t);
  for (let round = 0; round < 5; round++) {
    const results = await Promise.all([h.a, h.b, h.a].map((app) => h.write(app, 1, `from ${app.backend.id}`, { mode: 'append' })));
    for (const { status, body } of results) {
      assert.ok(status === 200 || /another backend/.test(body.error), `${status} ${body.error}`);
    }
  }
  assert.doesNotMatch(h.a.saved(1), /from b/);
  assert.doesNotMatch(h.b.saved(1), /from a/);
});

test('another app\'s user cannot join an open document with the same id', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const owner = await h.open(h.a, 1);
  const stranger = await h.open(h.b, 1);
  assert.equal(stranger.refused, true);
  assert.equal(await markdownOf(stranger.document), '');
  await owner.type('still saved to a');
  await waitFor(() => h.a.saved(1).includes('still saved to a'), 'the save to a');
  assert.equal(h.b.saves.length, 0);
});

test('the id is free for another app once the document is closed', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const owner = await h.open(h.a, 1);
  owner.destroy();
  await waitFor(() => h.server.documents.size === 0, 'the document to close');
  assert.equal((await h.write(h.b, 1, 'b now')).status, 200);
  assert.match(h.b.saved(1), /b now/);
});

test('a document that fails to load does not stay claimed', async (t) => {
  const h = await setup(t);
  h.a.down.GET = true;
  assert.equal((await h.write(h.a, 1, 'x')).status, 500);
  assert.equal((await h.write(h.b, 1, 'b now')).status, 200);
});

test('a failed save keeps the AI write and people\'s edits until it can be saved', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const writing = h.write(h.a, 1, words, { mode: 'append' });
  await waitFor(async () => (await markdownOf(person.document)).includes('word0'), 'typing to start');
  await person.type('person typed during the write');
  h.a.down.POST = true;

  const res = await writing;
  assert.equal(res.status, 422);
  assert.match(res.body.error, /Do not send it again/);
  person.destroy();
  await pause(300);
  h.a.down.POST = false;

  await waitFor(() => h.a.saved(1).includes('word29'), 'the retried save');
  assert.match(h.a.saved(1), /person typed during the write/);
  await waitFor(() => h.server.documents.size === 0, 'the document to close');
});

test('edits whose last save fails are saved once the app is back', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  const person = await h.open(h.a, 1);
  h.a.down.POST = true;
  await person.type('typed while the app was down');
  await pause(1000); // the save and its retries have failed
  person.destroy();
  await pause(200);
  h.a.down.POST = false;
  await waitFor(() => h.a.saved(1).includes('typed while the app was down'), 'the retried save');
});

test('shutdown saves held documents, and does not hang if it cannot', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  h.a.down.POST = true;
  assert.equal((await h.write(h.a, 1, 'never saved', { mode: 'append' })).status, 422);
  const started = Date.now();
  await h.close(1500);
  assert.ok(Date.now() - started < 3000, 'gave up');
});

test('shutdown saves a held document if the app is back', async (t) => {
  const h = await setup(t);
  await h.write(h.a, 1, SEED);
  h.a.down.POST = true;
  await h.write(h.a, 1, 'saved on the way out', { mode: 'append' });
  h.a.down.POST = false;
  await h.close(3000);
  assert.match(h.a.saved(1), /saved on the way out/);
});
