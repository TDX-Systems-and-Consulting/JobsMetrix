const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const Q = require('../hipshot-quote.js');
const base = { type: 'single', year: 1990, roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc', lateral: 'good', kitchen: 'keep' };
test('extra living area adds into the total used for paint and flooring', () => {
  const split = Q.quote({ ...base, sqft: 1200, extraSqft: 400 }), whole = Q.quote({ ...base, sqft: 1600 }), none = Q.quote({ ...base, sqft: 1200 });
  assert.equal(split.state.house.sqft, 1600); assert.equal(split.state.house.extraSqft, 400);
  assert.deepEqual([split.low, split.high], [whole.low, whole.high]);
  assert.ok(split.low > none.low);
});
test('pricing saved answers again does not add the extra area twice', () => {
  const a = Q.quote({ ...base, sqft: 1200, extraSqft: 400 }), b = Q.quote(a.answers);
  assert.equal(b.state.house.sqft, 1600); assert.deepEqual([b.low, b.high], [a.low, a.high]);
});
test('blank, bad or missing extra area counts as zero', () => {
  for (const x of [undefined, '', 'abc', -50]) assert.equal(Q.quote({ ...base, sqft: 1200, extraSqft: x }).state.house.sqft, 1200);
});
test('exterior paint stays on the above ground size', () => {
  const o = { ...base, paint: false, floorScope: 'none', extPaint: true };
  assert.equal(Q.quote({ ...o, sqft: 1200, extraSqft: 400 }).low, Q.quote({ ...o, sqft: 1200 }).low);
});
test('multi-unit splits the total across the units', () => {
  const o = { ...base, type: 'multi', units: 2, unitConditions: ['full', 'full'] };
  assert.equal(Q.quote({ ...o, sqft: 1600, extraSqft: 400 }).low, Q.quote({ ...o, sqft: 2000 }).low);
});
test('the team tool and the server share the same rules file', () => {
  assert.equal(fs.readFileSync(path.join(__dirname, '../hipshot-jason.js'), 'utf8'), fs.readFileSync(path.join(__dirname, '../../hipshot/jason.js'), 'utf8'));
});
