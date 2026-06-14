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

test('rejects missing name or url', () => {
  const store = tmpStore();
  assert.throws(() => store.create({ name: '', url: 'https://a.test' }), /name is required/);
  assert.throws(() => store.create({ name: 'A', url: '' }), /url is required/);
});

test('rejects url with embedded credentials', () => {
  const store = tmpStore();
  assert.throws(() => store.create({ name: 'A', url: 'https://user:pass@a.test' }), /credentials/);
});

test('non-array store file refuses to load', () => {
  const store = tmpStore();
  store.create({ name: 'A', url: 'https://a.test' });
  fs.writeFileSync(store.file, '{"not":"an array"}');
  assert.throws(() => new BackendStore({ dataDir: store.dir, adminSecret: 'admin-secret-xyz-123456' }), /corrupt/);
});

test('wrong admin key refuses to load', () => {
  const store = tmpStore();
  store.create({ name: 'A', url: 'https://a.test' });
  assert.throws(() => new BackendStore({ dataDir: store.dir, adminSecret: 'a-totally-different-key-000000' }));
});
