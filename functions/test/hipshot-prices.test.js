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
  assert.ok(Math.abs(H.linePrice({ unitCost: 100, markup: 30, costType: 'Materials' }) - 130) < 1e-9);
  // Never below today's standard markup, even when the line has none.
  assert.ok(Math.abs(H.linePrice({ unitCost: 100, unitPrice: 100, markup: 0, costType: 'Materials' }) - 120) < 1e-9);
  assert.ok(Math.abs(H.linePrice({ unitCost: 100, costType: 'Labor' }) - 117) < 1e-9);
});

test('summarize: kitchen excludes appliances and Job Standards', () => {
  const s = H.summarize([hilgardLike], { now: 'x' });
  assert.strictEqual(s.packages.kitchen.median, 14300); // 9000×1.20 + 3000×1.17
  assert.strictEqual(s.packages.appliances.median, 1800);
  assert.strictEqual(s.packages.bath.n, 1);
  assert.strictEqual(s.jobsWithLines, 1);
});

test('summarize: installed rates = material + labor', () => {
  const s = H.summarize([hilgardLike]);
  assert.strictEqual(s.rates.floor.median, 8.12);   // 1.89×1.20 + 5×1.17
  assert.strictEqual(s.rates.paint.median, 4.23);
  assert.strictEqual(s.rates.baseboard.median, 6.45);
  assert.strictEqual(s.rates.drywall.median, 5.22);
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

// Made-up jobs: a full kitchen (14 lines), a full bath (20 lines) and installed flooring.
const mkLines = (n, cost) => Array.from({ length: n }, (_, i) => ({ desc: 'line ' + i, qty: 1, unitCost: cost, costType: 'Labor' }));
const fullJob = (k, b, f) => ({ groups: [
  { name: 'Kitchen', items: mkLines(14, k) }, { name: 'Bath', items: mkLines(20, b) },
  { name: 'Living', items: [{ desc: 'LVP', unit: 'sqft', qty: 500, unitCost: f, costType: 'Materials' }, { desc: 'Install LVP flooring', unit: 'sqft', qty: 500, unitCost: 5, costType: 'Labor' }] }] });
const three = [fullJob(700, 300, 1.8), fullJob(1000, 400, 2), fullJob(1300, 500, 2.4)];
// 25 is a made-up test number. The real one is private.
test('public ranges: marked up, rounded, and nothing else is sent', () => {
  const p = H.publicRanges(H.summarize(three), 25);
  assert.deepStrictEqual(Object.keys(p).sort(), ['area', 'prices', 'updated', 'version']);
  assert.deepStrictEqual(Object.keys(p.prices).sort(), ['bath', 'floor', 'kit']);
  for (const k of Object.keys(p.prices)) assert.deepStrictEqual(Object.keys(p.prices[k]), ['low', 'high']);
  assert.ok(p.prices.floor.low > 7, 'low end is above the 7.00 middle cost');
});
test('repairs, copied estimates and labor-only floors do not count', () => {
  const pr = jobs => H.publicRanges(H.summarize(jobs), 25).prices;
  assert.deepStrictEqual(pr(three.slice(0, 2)), {});                                  // only 2 jobs
  assert.strictEqual(pr([three[0], three[0], three[0]]).kit, undefined);               // copies count once
  assert.strictEqual(pr([{ groups: three.flatMap(j => j.groups) }]).kit, undefined);    // 3 kitchens, 1 job
  const repair = { groups: [{ name: 'Kitchen', items: mkLines(4, 900) }, { name: 'Den', items: [{ desc: 'Install LVP', unit: 'sqft', unitCost: 1, costType: 'Labor' }] }] };
  assert.deepStrictEqual(pr([...three, repair]), pr(three));
});
test('no private markup set means nothing is published', () => {
  const s = H.summarize(three);
  for (const bad of [undefined, null, '', '25', 0, -5, 500, NaN]) assert.deepStrictEqual(H.publicRanges(s, bad).prices, {});
  assert.ok(H.publicRanges(s, 40).prices.kit.low > H.publicRanges(s, 25).prices.kit.low);
});
