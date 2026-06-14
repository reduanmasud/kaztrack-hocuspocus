import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashboardPage } from '../src/views.js';

test('malicious backend name cannot break out of the confirm JS context', () => {
  const evil = `'); alert(document.cookie); //`;
  const html = dashboardPage({ backends: [{ id: 'abc', name: evil, url: 'https://x.test' }], legacy: null });
  // The raw breakout sequence must NOT appear unescaped inside an onsubmit handler.
  assert.equal(html.includes(`confirm('Delete ${evil}`), false);
  // The name is carried via a data-name attribute, escaped.
  assert.match(html, /data-name="[^"]*alert/);
  // onsubmit reads from dataset, not an inlined literal.
  assert.match(html, /this\.dataset\.name/);
});
