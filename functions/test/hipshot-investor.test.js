// HIPSHOT_INVESTOR_V1: the investor calculator's server-side quote.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const Q = require('../hipshot-quote.js');

test('server engine copy matches the team Hipshot engine', () => {
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '../hipshot-jason.js'), 'utf8'), fs.readFileSync(path.join(__dirname, '../../hipshot/jason.js'), 'utf8'));
});
test('Bon Oak answers land on Jason range (no lead work when walls stay closed)', () => {
  const q = Q.quote({ type: 'single', sqft: 1100, roof: 'good', hvac: 'acmissing', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'good', lateral: 'good', kitchen: 'full', cabinets: 12, bathUpdate: 2, windows: 9, lighting: true, landscaping: true });
  assert.deepEqual([q.low, q.high], [50000, 60000]);
});
test('not sure = included, and the investor is told why (no prices)', () => {
  const q = Q.quote({ type: 'single', sqft: 1100 });
  assert.ok(q.why.some(w => /roof/.test(w)) && q.why.some(w => /furnace/.test(w)) && q.why.some(w => /water heater/.test(w)));
  assert.ok(!q.why.concat(q.scope).join(' ').includes('$'), 'no dollar amounts in what the investor reads');
});
test('hidden-condition worries widen the range instead of adding invented prices', () => {
  const base = Q.quote({ type: 'single', sqft: 1100, roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'good' });
  const worse = Q.quote({ type: 'single', sqft: 1100, roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'good', smells: true, trashed: true });
  assert.strictEqual(worse.low, base.low); assert.strictEqual(worse.high, base.high + 10000);
});
test('multifamily: building once, a range per unit, unknown units get the full allowance', () => {
  const q = Q.quote({ type: 'multi', units: 2, sqft: 1600, roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'good', stairwells: 1, unitConditions: ['turnover'] });
  const units = q.result.sections.filter(s => s.role === 'unit');
  assert.deepEqual(units.map(u => [u.low, u.high]), [[6000, 10000], [29000, 37000]]);
  assert.ok(q.why.some(w => /unit 2/.test(w)));
});
test('junk input is cleaned, not trusted', () => {
  const a = Q.clean({ sqft: '9999999', units: 'abc', roof: '<script>', windows: -4 });
  assert.deepEqual([a.sqft, a.units, a.roof, a.windows], [1400, 2, 'unsure', 0]);
});
