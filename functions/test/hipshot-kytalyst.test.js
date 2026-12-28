// Customer Hipshot → KYTALYST handoff URL builder.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const H = require('../../hipshot/app.js');

const SAMPLE = '3904 Walsh St, St. Louis, MO';

test('handoff URL prefills address and rounded Hipshot rehab range', () => {
  const href = H.kytalystHandoffUrl({ address: SAMPLE, rehabLow: 75000.4, rehabHigh: 89999.6 });
  const url = new URL(href);
  assert.strictEqual(url.origin + url.pathname, 'https://kytalyst.com/');
  assert.strictEqual(url.searchParams.get('address'), SAMPLE);
  assert.strictEqual(url.searchParams.get('rehabLow'), '75000');
  assert.strictEqual(url.searchParams.get('rehabHigh'), '90000');
  assert.ok(!/NaN|undefined|null/i.test(href));
});

test('missing or blank address is omitted from the handoff URL', () => {
  const href = H.kytalystHandoffUrl({ address: '   ', rehabLow: 55000, rehabHigh: 65000 });
  const url = new URL(href);
  assert.strictEqual(url.searchParams.has('address'), false);
  assert.strictEqual(url.searchParams.get('rehabLow'), '55000');
  assert.strictEqual(url.searchParams.get('rehabHigh'), '65000');
});

test('uncalculated or invalid range links cleanly to KYTALYST with no broken params', () => {
  for (const opts of [
    {},
    { address: SAMPLE },
    { rehabLow: 75000 },
    { rehabHigh: 90000 },
    { rehabLow: NaN, rehabHigh: 90000, address: SAMPLE },
    { rehabLow: undefined, rehabHigh: undefined, address: SAMPLE },
    { rehabLow: 'nope', rehabHigh: 90000 }
  ]) {
    const href = H.kytalystHandoffUrl(opts);
    assert.strictEqual(href, 'https://kytalyst.com/');
    assert.ok(!/[?&](rehabLow|rehabHigh|address)=/.test(href));
    assert.ok(!/NaN|undefined/i.test(href));
  }
});

test('customer Hipshot page keeps the Hipshot Pro card, disclaimer, and company name', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../hipshot/index.html'), 'utf8');
  assert.match(html, /NEXT STEP · HIPSHOT PRO/);
  assert.match(html, /Upgrade to Hipshot Pro →/);
  assert.match(html, /id="kytalystCta"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
  assert.match(html, /Ballpark estimate, not a bid/);
  assert.match(html, /JTXD Systems &amp; Consulting/);
  assert.doesNotMatch(html, /\bForge\b|\bARIS\b/);
  assert.match(html, /src="app\.js"/);
});
