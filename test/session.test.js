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

test('non-string secret fails safely (no throw)', () => {
  const token = issueSession(SECRET);
  assert.equal(verifySession(token, null), false);
  assert.equal(verifySession(token, undefined), false);
});
