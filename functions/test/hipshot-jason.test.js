// Jason's Hipshot method (Hipshot Development Package, Dec 26, 2026): his acceptance checks.
const test = require('node:test');
const assert = require('node:assert');
const J = require('../../hipshot/jason.js');
const R = J.rates();
const H = { sqft: 1400, stories: 1 };

test('paint and flooring follow his table', () => {
  const t = { 600: 8000, 900: 8000, 1000: 8000, 1200: 10000, 1500: 13000, 1800: 16000, 1900: 16000, 2000: 16000, 2200: 18000, 2500: 21000, 1050: 9000 };
  for (const [s, v] of Object.entries(t)) assert.strictEqual(J.paintFloor(Number(s), R), v, s + ' sq ft');
});
test('midgrade kitchen example is $20,750 with appliances', () => {
  const v = J.lineValue({ kind: 'kitchen', opts: { grade: 'M', cabinets: 15, counter: 'stone', counterSqft: 30, backsplash: true, appliances: true } }, J.normalizeHouse(H), R);
  assert.strictEqual(v.total, 20750);
  assert.match(v.scope, /midgrade kitchen renovation with stone countertops, backsplash and appliances/);
  const rp = J.lineValue({ kind: 'kitchen', opts: { repaint: true, cabinets: 10 } }, J.normalizeHouse(H), R);
  assert.strictEqual(rp.total, 2500);
});
test('partial bath $1,500 rounds to $2,000; full baths carry the top of the grade', () => {
  assert.strictEqual(J.lineValue({ kind: 'bathPart', opts: { toilet: true, vanity: 'C', floor: true } }, J.normalizeHouse(H), R).total, 2000);
  assert.deepEqual(['C', 'M', 'H'].map(g => J.lineValue({ kind: 'bath', opts: { grade: g } }, J.normalizeHouse(H), R).total), [8000, 12000, 18000]);
});
test('typed amount wins, times multiplies', () => {
  const v = J.lineValue({ kind: 'waterHeater', amount: '2400', times: 2 }, J.normalizeHouse(H), R);
  assert.deepEqual([v.each, v.total, v.overridden, v.scope], [2400, 4800, true, 'water heater replacement (2)']);
});
test('$53K of known scope gives $55K - $65K, and $100K+ starts at a $15K spread', () => {
  const s = J.sectionValue({ lines: [{ kind: 'custom', label: 'Work', amount: 53000 }] }, J.normalizeHouse(H), R);
  assert.deepEqual([s.low, s.high, s.spread], [55000, 65000, 10000]);
  const s15 = J.sectionValue({ lines: [{ kind: 'custom', label: 'Work', amount: 53000 }], spread: 15000 }, J.normalizeHouse(H), R);
  assert.strictEqual(s15.high, 70000);
  const big = J.sectionValue({ lines: [{ kind: 'custom', label: 'Work', amount: 101000 }] }, J.normalizeHouse(H), R);
  assert.deepEqual([big.low, big.spread, big.high], [105000, 15000, 120000]);
});
test('Bon Oak style: base and optional sections, customer text has no line prices', () => {
  const r = J.hipshot({ house: { sqft: 1100 }, sections: [
    { uid: 'a', name: 'Base renovation', lines: [
      { kind: 'custom', label: 'Landscaping', group: 'Exterior', amount: 2500, scope: 'landscaping' },
      { kind: 'paint' }, { kind: 'floor' }, { kind: 'kitchen', opts: { grade: 'C', cabinets: 12, counter: 'laminate', laminate: 800, appliances: true } },
      { kind: 'hvac', opts: { what: 'ac' } }] },
    { uid: 'b', name: 'Optional basement build-out', optional: true, lines: [{ kind: 'custom', label: 'Basement', group: 'Basement', amount: 24000, scope: 'basement build-out' }] }] });
  const [base, opt] = r.sections;
  assert.strictEqual(base.subtotal, 2500 + 9000 + 9000 + 12 * 600 + 800 + 5000 + 6000);
  assert.deepEqual([opt.low, opt.high], [25000, 30000]);
  assert.deepEqual([r.low, r.high], [base.low, base.high], 'optional work stays out of the hipshot range');
  const txt = J.customerText(r, '100662 Bon Oak');
  assert.match(txt, /Interior: Painting, flooring, and contractor-grade kitchen renovation with laminate countertops and appliances\./);
  assert.match(txt, /Mechanical: A\/C unit replacement\./);
  assert.ok(!/\$2,500|\$9,000|\$6,000/.test(txt), 'no category prices in the customer text');
});
test('pre-1971 house without a lead line gets the hint', () => {
  assert.ok(J.hipshot({ house: { year: 1955 }, sections: [{ lines: [] }] }).leadHint);
  assert.ok(!J.hipshot({ house: { year: 1955 }, sections: [{ lines: [{ kind: 'lead' }] }] }).leadHint);
});
