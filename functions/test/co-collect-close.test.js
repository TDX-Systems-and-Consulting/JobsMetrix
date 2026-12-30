const test = require('node:test'), assert = require('node:assert'), Module = require('module');
// The Firebase packages aren't needed for the check.
const load = Module._load; Module._load = function (n, ...a) { if (/^firebase-/.test(n)) return { pubsub: { schedule: () => ({ timeZone: () => ({ onRun: () => 0 }) }) } }; return load.call(this, n, ...a); };
const { collected } = require('../co-collect-close')._test; Module._load = load;
test('the linked invoice decides', () => {
  assert.equal(collected({ status: 'Invoiced', invoiceId: 'i1' }, { status: 'Paid' }), true);
  assert.equal(collected({ status: 'Paid', invoiceId: 'i1' }, { status: 'Sent' }), false);
  assert.equal(collected({ status: 'Paid', invoiceId: 'i1' }, null), false);
});
test('with no invoice, the change order status decides', () => {
  assert.equal(collected({ status: 'Paid' }, null), true); assert.equal(collected({ status: 'Customer Approved' }, null), false);
  assert.equal(collected(null, null), false);
});
