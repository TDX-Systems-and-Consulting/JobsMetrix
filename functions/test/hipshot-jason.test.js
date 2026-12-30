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
test('design-grade kitchen example is $20,750 with appliances', () => {
  const v = J.lineValue({ kind: 'kitchen', opts: { grade: 'M', cabinets: 15, counter: 'stone', counterSqft: 30, backsplash: true, appliances: true } }, J.normalizeHouse(H), R);
  assert.strictEqual(v.total, 20750);
  assert.match(v.scope, /design-grade kitchen renovation with stone countertops, backsplash and appliances/);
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

// HIPSHOT_MULTI_V1: Jason's follow-up answers (Dec 26) — multifamily adds item lows and highs,
// keeps building-wide uncertainty in the building section, and adds a small allowance per unit.
test('6958 Chippewa rebuilt the way Jason priced it', () => {
  const c = (label, amount, high, group) => ({ kind: 'custom', label, amount, amountHigh: high, group, scope: label.toLowerCase() });
  const r = J.hipshot({ house: { type: 'multi', sqft: 3200 }, sections: [
    { uid: 'b', name: 'Exterior, common stairwells & basement', role: 'base', roundTo: 0, lines: [
      c('Tuckpointing', 2500, '', 'Exterior'), c('Outlets', 70, '', 'Common stairwells (2)'), c('Stairwell paint', 4000, '', 'Common stairwells (2)'), c('Drywall patching', 2000, '', 'Common stairwells (2)'),
      c('Basement paint', 4000, '', 'Basement'), { kind: 'stack', group: 'Basement' }, { kind: 'waterHeater', amount: 2400, times: 2, group: 'Basement' }, c('Lighting', 400, '', 'Basement'), { kind: 'panel', times: 2, group: 'Basement' }] },
    { uid: 'u', name: 'Unit 2W', role: 'unit', roundTo: 0, lines: [c('Paint', 6000, '', 'Unit'), c('Lighting', 2000, '', 'Unit'), c('Tile resurfacing', 500, '', 'Unit'), c('Inspection items', 800, '', 'Unit'), { kind: 'bathPart', opts: { surround: 'ceiling' }, group: 'Unit' }] },
    { uid: 'h', name: 'Additional HVAC considerations', role: 'base', roundTo: 0, lines: [{ kind: 'hvac', amount: 14000, amountHigh: 27000, scope: 'two to three furnace and A/C systems approaching replacement age', group: 'Mechanical' }] },
    { uid: 'u2', name: 'Unit 1E', role: 'unit', spread: 0, roundTo: 0, lines: [{ kind: 'unitAllow', amount: 29200, amountHigh: 34200, scope: 'standard scope plus full kitchen, bathroom and flooring renovation allowance' }] }] });
  const [b, u, h, u2] = r.sections;
  assert.deepEqual([b.low, b.high, b.spread], [35770, 37770, 0], 'building = his handwritten items, stack $8K-$10K');
  assert.deepEqual([u.low, u.high], [13300, 15300], 'unit items + $2K unit allowance');
  assert.deepEqual([h.low, h.high], [14000, 27000]);
  assert.deepEqual(r.summary.map(x => [x.low, x.high]), [[63070, 80070], [92270, 114270]]);
  assert.match(r.summary[0].label, /One unit \(Unit 2W\) \+ building/);
  const txt = J.customerText(r, '6958 Chippewa');
  assert.match(txt, /01 Exterior, common stairwells & basement[\s\S]*02 Individual unit renovation budgets[\s\S]*Unit 2W: .*\$13,300 - \$15,300[\s\S]*03 Additional HVAC[\s\S]*04 Budget summary/);
});
test('multifamily paint needs a typed amount; whole-house minimum is not applied to a unit', () => {
  const v = J.lineValue({ kind: 'paint' }, J.normalizeHouse({ type: 'multi', sqft: 3200 }), R);
  assert.deepEqual([v.total, /size/.test(v.flag)], [0, true]);
});
test('single-family is unchanged: ranged items count at their top, then round up + $10K', () => {
  const s = J.sectionValue({ lines: [{ kind: 'stack' }, { kind: 'hvac' }] }, J.normalizeHouse(H), R);
  assert.deepEqual([s.subtotal, s.low, s.high], [19000, 20000, 30000]);
});
