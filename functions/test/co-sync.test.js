const test = require('node:test'), assert = require('node:assert'), Module = require('module');
// The Firebase packages aren't needed for the math.
const load = Module._load; Module._load = function (n, ...a) { if (/^firebase-/.test(n)) return { firestore: { document: () => ({ onWrite: () => 0 }) } }; return load.call(this, n, ...a); };
const { shiftWorkDays, dayChange, approvedTotal } = require('../co-sync')._test; Module._load = load;
test('days skip weekends, both ways', () => {
  assert.equal(shiftWorkDays('2027-01-08', 1), '2027-01-11'); assert.equal(shiftWorkDays('2027-01-11', -1), '2027-01-08');
  assert.equal(shiftWorkDays('2027-01-06', 5), '2027-01-13'); assert.equal(shiftWorkDays('', 1), '');
});
const co = (status, days, daysApplied) => ({ status, days, ...(daysApplied === undefined ? {} : { daysApplied }) });
test('approval moves the job once', () => {
  assert.equal(dayChange(null, co('Priced', 2)), null);
  assert.deepEqual(dayChange(co('Priced', 2), co('Customer Approved', 2)), { move: 2, applied: 2 });
  assert.equal(dayChange(co('Customer Approved', 2), co('Customer Approved', 2, 2)), null); assert.equal(dayChange(co('Customer Approved', 2, 2), co('Invoiced', 2, 2)), null);
});
test('undoing, editing or deleting an approved change order corrects the date', () => {
  assert.deepEqual(dayChange(co('Invoiced', 2, 2), co('Void', 2, 2)), { move: -2, applied: 0 }); assert.deepEqual(dayChange(co('Paid', 2, 2), co('Paid', 3, 2)), { move: 1, applied: 3 });
  assert.deepEqual(dayChange(co('Paid', 2, 2), null), { move: -2, applied: null });
});
test('change orders approved before this never move a job', () => assert.equal(dayChange(co('Paid', 5), co('Paid', 5)), null));
test('only approved change orders count toward the job total', () => assert.equal(approvedTotal([{ status: 'Paid', amount: 100.1 }, { status: 'Invoiced', amount: 50 }, { status: 'Priced', amount: 999 }, { status: 'Customer Approved', amount: -20 }]), 130.1));
