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

test('token without a doc claim is rejected (no doc:undefined match)', () => {
  const token = jwt.sign({ sub: 'u1', perm: 'edit' }, backends[0].jwtSecret);
  assert.equal(resolveBackend({ token, documentName: 'doc:undefined', backends }), null);
});
