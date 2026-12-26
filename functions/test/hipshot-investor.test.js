// HIPSHOT_INVESTOR_V1: the investor calculator's server-side quote.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const Q = require('../hipshot-quote.js');

test('server engine copy matches the team Hipshot engine', () => {
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '../hipshot-jason.js'), 'utf8'), fs.readFileSync(path.join(__dirname, '../../hipshot/jason.js'), 'utf8'));
});
test('Bon Oak with Jason\u2019s confirmed rates (windows $800, lighting $4/sq ft, yard $1K, laminate $500 per 8 ft)', () => {
  const q = Q.quote({ type: 'single', sqft: 1100, roof: 'good', hvac: 'acmissing', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc', lateral: 'good', kitchen: 'full', cabinets: 12, counterFt: 16, bathUpdate: 2, windows: 9, lighting: true, yard: 'light' });
  const sub = 9000 + 9000 + (12 * 600 + 1000 + 5000) + 2 * 2000 + 2000 + 7200 + 1000 + 6000; // contractor-grade lighting ~$2,000
  assert.strictEqual(q.result.sections[0].subtotal, sub);
  assert.deepEqual([q.low, q.high], [55000, 65000]);
  const rental = Q.quote({ type: 'single', sqft: 1100, goal: 'rental', finish: 'M', lighting: true });
  assert.ok(rental.state.sections[0].lines.some(l => l.label === 'Lighting' && l.amount === 2000), 'rental lighting $2,000');
  const flipM = Q.quote({ type: 'single', sqft: 1100, finish: 'M', lighting: true });
  assert.ok(flipM.state.sections[0].lines.some(l => l.label === 'Lighting' && l.amount === 4500), 'midgrade flip $4 per sq ft');
  assert.ok(!q.why.some(w => /lead/.test(w)), 'no lead allowance unless walls are opened');
});
test('lead-safe allowance only when a pre-1971 house has walls opened', () => {
  const q = Q.quote({ type: 'single', sqft: 1100, year: 1955, openWalls: 1, bigOpening: true });
  assert.ok(q.why.some(w => /lead/.test(w)));
  assert.ok(q.state.sections[0].lines.some(l => l.label === 'Open walls' && l.amount === 5000), '8-10 ft opening about $5,000');
  assert.ok(q.review.some(r => /engineering/.test(r)), 'wider than 10 ft is flagged, not priced');
});
test('ages follow Jason: furnace over 20, water heater over 10; cast iron that looks fine is not included', () => {
  const q = Q.quote({ type: 'single', sqft: 1100, roof: 'good', hvac: 'mid', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'castok', lateral: 'good' });
  const kinds = q.state.sections[0].lines.map(l => l.kind);
  assert.ok(!kinds.includes('hvac') && !kinds.includes('waterHeater') && !kinds.includes('stack'));
});
test('not sure = included, and the investor is told why (no prices)', () => {
  const q = Q.quote({ type: 'single', sqft: 1100 });
  assert.ok(q.why.some(w => /roof/.test(w)) && q.why.some(w => /furnace/.test(w)) && q.why.some(w => /water heater/.test(w)));
  assert.ok(!q.why.concat(q.scope).join(' ').includes('$'), 'no dollar amounts in what the investor reads');
});
test('hidden-condition worries widen the range instead of adding invented prices', () => {
  const base = Q.quote({ type: 'single', sqft: 1100, roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc' });
  const worse = Q.quote({ type: 'single', sqft: 1100, roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc', smells: true, trashed: true });
  assert.strictEqual(worse.low, base.low); assert.strictEqual(worse.high, base.high + 5000, 'one bump to the top of his $10K-$15K, not one per worry');
});
test('multifamily: building once, a range per unit, unknown units get the full allowance', () => {
  const q = Q.quote({ type: 'multi', units: 2, sqft: 1600, goal: 'rental', roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc', stairwells: 1, unitConditions: ['turnover'] });
  const units = q.result.sections.filter(s => s.role === 'unit');
  // Unit 2 (unknown) is priced like a standard flip of an 800 sq ft unit: paint $6,400 -> $6,500, floor $6,500,
  // kitchen 10 x $600 + laminate $1,000 + appliances $5,000, contractor bath $8,000, rental lighting $2,000.
  assert.deepEqual(units.map(u => [u.low, u.high]), [[6000, 10000], [35000, 37000]]);
  assert.ok(q.why.some(w => /unit 2/.test(w)));
});
test('junk input is cleaned, not trusted', () => {
  const a = Q.clean({ sqft: '9999999', units: 'abc', roof: '<script>', windows: -4 });
  assert.deepEqual([a.sqft, a.units, a.roof, a.windows], [1400, 2, 'unsure', 0]);
});
test('unit choices: paint everything $6-8K; "some updates" built from his categories lands near 6958 unit 1W', () => {
  const q = Q.quote({ type: 'multi', units: 2, sqft: 1600, goal: 'rental', roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc', unitConditions: ['turnover', 'partial'] });
  const [t, p] = q.result.sections.filter(s => s.role === 'unit');
  assert.deepEqual([t.low, t.high], [6000, 10000]);
  // 800 sq ft: paint $6,500 + floor $6,500 + cabinet repaint 10 x $250 + laminate $1,000 + toilet/vanity $1,000 + lighting $2,000 = $19,500
  assert.deepEqual([p.sumLow, p.low, p.high], [19500, 20000, 22000]);
});
test('stairwells $1,000 per floor (drywall only if damaged); basement $4,000, +$2,000 for ceilings, any property type', () => {
  const base = { roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc', lateral: 'good' };
  const chip = Q.quote(Object.assign({ type: 'multi', units: 4, sqft: 3200, stories: 2, stairwells: 2, stairDamage: true, basement: 'paint', unitConditions: ['renovated', 'renovated', 'renovated', 'renovated'] }, base));
  const L = chip.state.sections[0].lines;
  assert.deepEqual(['Stairwell paint', 'Stairwell drywall', 'Basement paint'].map(n => (L.find(l => l.label === n) || {}).amount), [4000, 2000, 4000], 'matches his 6958 notes');
  const sf = Q.quote(Object.assign({ type: 'single', sqft: 1100, basement: 'ceiling', paint: false, flooring: false, kitchen: 'keep' }, base));
  assert.ok(sf.state.sections[0].lines.some(l => l.label === 'Basement paint' && l.amount === 6000));
});
test('work Jason has not priced is listed as not included, never guessed', () => {
  const q = Q.quote({ type: 'single', sqft: 1100, notPriced: ['siding', 'deck', 'bogus'] });
  assert.deepEqual(q.notIncluded, ['Siding', 'Deck or porch work']);
  assert.ok(!q.state.sections[0].lines.some(l => /siding|deck/i.test(l.label || '')));
});
test('exterior paint = interior formula; some-rooms flooring at $8/sq ft; Hickory lands on Jason', () => {
  const base = { roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'modern', knob: 'no', stack: 'pvc', lateral: 'good', kitchen: 'keep', paint: false };
  const q = Q.quote(Object.assign({ type: 'single', sqft: 1600, extPaint: true, floorScope: 'some', floorSqft: 600 }, base));
  const L = q.state.sections[0].lines;
  assert.ok(L.some(l => l.label === 'Exterior painting' && l.amount === 14000));
  assert.ok(L.some(l => l.label === 'Flooring' && l.amount === 5000));
  // 2141 Hickory (Jason: $75,000-$85,000; deck sealing, fence and office still not priced here)
  const h = Q.quote({ type: 'single', sqft: 1600, year: 1890, stories: 3, goal: 'flip', finish: 'M', roof: 'good', hvac: 'new', waterHeater: 'new', panel: 'fuses', knob: 'no', stack: 'castok', lateral: 'good',
    kitchen: 'full', cabinets: 14, counterFt: 16, fullBathReno: 1, bathUpdate: 1, paint: true, extPaint: true, floorScope: 'some', floorSqft: 600, notPriced: ['deck', 'fence', 'extraRoom'] });
  assert.deepEqual([h.low, h.high], [75000, 85000]);
});
