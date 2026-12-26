// Run: cd functions && node --test test/
// HIPSHOT_SHEET_V1: the team Hipshot page and price sheet (hipshot/*.js at the site root).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const C = require('../../hipshot/core.js');
const P = require('../hipshot-prices');

test('browser copy of the price logic matches the server file', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'hipshot-prices.js'), 'utf8').replace("'use strict';", '').replace('module.exports = {', 'const __api = {');
  const browser = fs.readFileSync(path.join(__dirname, '..', '..', 'hipshot', 'hipshot-prices.js'), 'utf8');
  assert.ok(browser.includes(server), 'hipshot/hipshot-prices.js is out of date: copy functions/hipshot-prices.js again');
});

const sheet = {
  kit: { M: { low: 20000, high: 30000 } },
  bath: { L: { low: 3000, high: 4000 }, F: { low: 18000, high: 24000 } },
  floor: { M: { low: 6, high: 8 } },
  roof: { M: { low: 5, high: 6 } },
  win: { M: { low: 700, high: 900 } },
};
test('rooms each get their own level, custom lines add in, unpriced rooms are listed not guessed', () => {
  const rooms = [
    { uid: 'a', itemId: 'kit', label: 'Kitchen', level: 'M' },
    { uid: 'b', itemId: 'bath', label: 'Basement bath', level: 'L' },
    { uid: 'c', itemId: 'bath', label: 'Master bath', level: 'F' },
    { uid: 'd', itemId: 'floor', label: 'Flooring', level: 'M', qty: '' },
    { uid: 'e', itemId: 'roof', label: 'Roof', level: 'M' },
    { uid: 'f', itemId: 'hvac', label: 'Furnace', level: 'M' },
    { uid: 'g', itemId: 'win', label: 'Front windows', level: 'M', qty: 4 },
  ];
  const custom = [{ uid: 'x', label: 'Rebuild back steps', low: 1000, high: 1400 }, { uid: 'y', label: '', low: 5, high: 6 }];
  const r = C.estimate(sheet, { house: { sqft: 1000, stories: 1 }, rooms, custom, contingency: 0.1 });
  const by = Object.fromEntries(r.lines.map(l => [l.uid, l]));
  assert.deepEqual([by.b.name, by.b.low, by.c.name, by.c.high], ['Basement bath', 3000, 'Master bath', 24000]);
  assert.deepEqual([by.d.qty, by.d.low, by.d.high], [850, 5100, 6800]);      // 85% of house
  assert.deepEqual([by.e.low, by.e.high], [6500, 7800]);                    // 1000 / 1 story x 1.3 roof sq ft
  assert.deepEqual([by.g.qty, by.g.low], [4, 2800]);
  assert.deepEqual([by.x.name, by.x.low, by.x.levelName], ['Rebuild back steps', 1000, 'Custom']);
  assert.ok(!by.y, 'a custom line needs a name');
  assert.deepEqual(r.unpriced, ['Furnace (Mid)']);
  assert.ok(r.low > 0 && r.high > r.low && r.hipshot >= r.low && r.hipshot <= r.high);
});
test('a bad sheet cell counts as not priced', () => {
  assert.equal(C.priced({ kit: { M: { low: 5, high: 2 } } }, 'kit', 'M'), false);
  assert.equal(C.priced({ kit: { M: { low: '', high: 2 } } }, 'kit', 'M'), false);
  assert.equal(C.priced(sheet, 'kit', 'M'), true);
});
test('catalog recipes add up and show their math', () => {
  const wh = C.catalogCell(C.CATALOG.wh.M);                  // 526.80 + 2106 + 41.30 = 2674.10
  assert.ok(wh.low <= 2674.1 * 0.92 + 50 && wh.high >= 2674.1 * 1.08 - 50);
  assert.match(wh.src, /^Catalog: Water heater/);
  const roof = C.catalogCell(C.CATALOG.roof.M);              // about $5.50 per roof sq ft
  assert.ok(roof.low > 4.5 && roof.high < 6.5, JSON.stringify(roof));
});
const L = (desc, qty, unit, unitCost, markup, costType) => ({ desc, qty, unit, unitCost, markup, costType });
const job = extra => ({ groups: [{ name: 'Exterior', items: extra }] });
test('JTXD job totals become suggestions only with 3 or more jobs, at the matching level', () => {
  const jobs = [
    job([L('Replace gutters and downspouts', 1, 'ea', 1500, 20, 'Subcontractor')]),
    job([L('New gutters', 1, 'ea', 1700, 20, 'Subcontractor')]),
    job([L('Gutter replacement', 1, 'ea', 1600, 20, 'Subcontractor')]),
    job([L('Sewer lateral repair', 1, 'ea', 6000, 20, 'Subcontractor')]),
  ];
  const area = C.areaStats(jobs, P);
  assert.equal(area.gut.n, 3);
  const s = C.suggest({ full: {}, packages: {} }, area, null);
  assert.ok(s.gut && s.gut.M, 'gutter totals near $2,000 are the Mid level');
  assert.match(s.gut.L.src, /^Catalog/, 'Light comes from the catalog, not the job totals');
  assert.match(s.gut.M.src, /JTXD estimates, 3 jobs/);
  assert.ok(!s.sewer, 'one sewer job is not enough');
  assert.ok(s.wh && s.wh.M && /Catalog/.test(s.wh.M.src), 'catalog fills what jobs cannot');
});
test('the hipshot cushion is added to suggestions and named', () => {
  const s = C.suggest({ full: { kitchen: { n: 4, min: 15000, p25: 20000, median: 22000, p75: 26000, max: 30000 } }, packages: {} }, {}, 10);
  assert.deepEqual([s.kit.M.low, s.kit.M.high], [22000, 28600]);
  assert.match(s.kit.M.src, /10% hipshot cushion/);
});
