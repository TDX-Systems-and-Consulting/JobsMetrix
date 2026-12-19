// Run: cd functions && node --test test/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const H = require('../hipshot-prices');

const L = (desc, qty, unit, unitCost, markup, costType, extra) =>
  Object.assign({ desc, qty, unit, unitCost, markup, costType }, extra || {});

const hilgardLike = {
  groups: [
    { name: 'Job Standards', stdGroup: true, items: [L('Dumpster', 1, 'ea', 600, 15, 'Subcontractor')] },
    { name: 'Kitchen', items: [
      L('Cabinets', 1, 'ea', 9000, 15, 'Materials'),
      L('Cabinet install labor', 1, 'ea', 3000, 15, 'Labor'),
      L('Refrigerator', 1, 'ea', 1500, 0, 'Materials'),
    ] },
    { name: 'Full bath 1', items: [
      L('Vanity', 1, 'ea', 800, 15, 'Materials'),
      L('Tile labor', 1, 'ea', 5000, 15, 'Labor'),
      L('Baaseboards', 30, 'LF', 0.99, 15, 'Materials'),
      L('Baseboard labor', 30, 'LF', 4.5, 15, 'Labor'),
    ] },
    { name: 'Living room', items: [
      L('LVP flooring', 400, 'sf', 1.89, 15, 'Materials'),
      L('LVP install labor', 400, 'sf', 5.0, 15, 'Labor'),
      L('Paint 1 coat', 900, 'sf', 0.6, 15, 'Materials'),
      L('Paint labor', 900, 'sf', 3.0, 15, 'Labor'),
      L('Drywall patch', 40, 'sf', 0.94, 15, 'Materials'),
      L('Drywall labor', 40, 'sf', 3.5, 15, 'Labor'),
    ] },
  ],
};

test('linePrice prefers unitPrice, else cost × markup', () => {
  assert.strictEqual(H.linePrice({ unitPrice: 7, unitCost: 1, markup: 50 }), 7);
  assert.ok(Math.abs(H.linePrice({ unitCost: 100, markup: 15 }) - 115) < 1e-9);
});

test('summarize: kitchen excludes appliances and Job Standards', () => {
  const s = H.summarize([hilgardLike], { now: 'x' });
  assert.strictEqual(s.packages.kitchen.median, 13800); // (9000+3000)×1.15
  assert.strictEqual(s.packages.appliances.median, 1500);
  assert.strictEqual(s.packages.bath.n, 1);
  assert.strictEqual(s.jobsWithLines, 1);
});

test('summarize: installed rates = material + labor', () => {
  const s = H.summarize([hilgardLike]);
  assert.strictEqual(s.rates.floor.median, 7.92);   // (1.89+5)×1.15
  assert.strictEqual(s.rates.paint.median, 4.14);
  assert.strictEqual(s.rates.baseboard.median, 6.31);
  assert.strictEqual(s.rates.drywall.median, 5.11);
  assert.strictEqual(s.rates.floor.unit, 'sqft floor');
});

test('summarize: output has no names, costs or margins', () => {
  const json = JSON.stringify(H.summarize([hilgardLike]));
  assert.ok(!/Hilgard|Vanity|Cabinets|unitCost|markup|margin/i.test(json));
});

test('summarize: empty and material-only jobs are safe', () => {
  const s = H.summarize([{ groups: [] }, { groups: [{ name: 'Den', items: [L('LVP', 100, 'sf', 2, 15, 'Materials')] }] }]);
  assert.strictEqual(s.rates.floor, null);
  assert.strictEqual(s.packages.kitchen, null);
  assert.strictEqual(s.jobsScanned, 2);
});

test('stats over several jobs', () => {
  const st = H.stats([10, 20, 30, 40]);
  assert.deepStrictEqual([st.n, st.min, st.median, st.max], [4, 10, 25, 40]);
});
