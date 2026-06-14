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
