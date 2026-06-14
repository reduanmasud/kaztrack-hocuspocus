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

test('rate limits repeated login attempts', async () => {
  const { server, port } = await startServer();
  let last;
  for (let i = 0; i < 10; i++) last = await req(port, 'POST', '/login', { body: 'secret=wrong' });
  assert.equal(last.status, 429);
  server.close();
});

test('logout clears the cookie', async () => {
  const { server, port } = await startServer();
  const login = await req(port, 'POST', '/login', { body: `secret=${ADMIN_SECRET}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const out = await req(port, 'POST', '/logout', { cookie, body: '' });
  assert.equal(out.status, 302);
  assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
  server.close();
});

test('regenerate returns new secrets for an existing backend', async () => {
  const { server, port, store } = await startServer();
  const login = await req(port, 'POST', '/login', { body: `secret=${ADMIN_SECRET}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  await req(port, 'POST', '/api/backends', { cookie, body: 'name=Acme&url=https://acme.test' });
  const id = store.list()[0].id;
  const before = store.all()[0].jwtSecret;
  const res = await req(port, 'POST', `/api/backends/${id}/regenerate`, { cookie, body: '' });
  assert.equal(res.status, 200);
  assert.notEqual(store.all()[0].jwtSecret, before);
  server.close();
});

test('adminEnabled:false serves disabled page and /api/* falls through', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-router-disabled-'));
  const store = new BackendStore({ dataDir: dir, adminSecret: '' });
  const config = { adminSecret: '', adminEnabled: false, legacy: null };
  const router = createAdminRouter({ store, config });
  const server = http.createServer(async (req, res) => {
    if (!(await router.handle(req, res))) { res.writeHead(404); res.end('nf'); }
  });
  const port = await new Promise((resolve) => {
    server.listen(0, () => resolve(server.address().port));
  });

  const home = await req(port, 'GET', '/');
  assert.match(home.body, /Admin disabled/);

  const api = await req(port, 'POST', '/api/backends', { body: 'name=X&url=https://x.test' });
  assert.equal(api.status, 404);
  assert.equal(api.body, 'nf');

  server.close();
});
