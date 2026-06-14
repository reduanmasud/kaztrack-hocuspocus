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

test('constantTimeEqual handles non-string and empty input', () => {
  assert.equal(constantTimeEqual(42, 42), true);
  // String(null) === 'null', so these are equal after coercion
  assert.equal(constantTimeEqual(null, 'null'), true);
  // A non-null value that differs in length should not match
  assert.equal(constantTimeEqual(null, 'not-null'), false);
  assert.equal(constantTimeEqual('', ''), true);
});

test('encrypt/decrypt reject a non-Buffer key', () => {
  assert.throws(() => encrypt('x', 'not-a-buffer-key'), /32-byte Buffer/);
  assert.throws(() => decrypt({ iv: '', tag: '', ct: '' }, 'nope'), /32-byte Buffer/);
});
