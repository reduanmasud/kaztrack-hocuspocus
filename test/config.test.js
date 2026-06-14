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

test('ADMIN_SECRET shorter than 32 chars throws', () => {
  assert.throws(() => loadConfig({ ADMIN_SECRET: 'short' }), /at least 32/);
});

test('invalid PORT throws', () => {
  assert.throws(() => loadConfig({ ADMIN_SECRET: 'x'.repeat(32), PORT: 'abc' }), /PORT/);
  assert.throws(() => loadConfig({ ADMIN_SECRET: 'x'.repeat(32), PORT: '70000' }), /PORT/);
});

test('invalid STORE_DEBOUNCE_MS throws', () => {
  assert.throws(() => loadConfig({ ADMIN_SECRET: 'x'.repeat(32), STORE_DEBOUNCE_MS: 'abc' }), /STORE_DEBOUNCE_MS/);
});
