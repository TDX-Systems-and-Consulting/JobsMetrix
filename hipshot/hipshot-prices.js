// Browser copy of functions/hipshot-prices.js (kept identical by tests). Do not edit here.
(function (root) {
'use strict';
// HIPSHOT_PRICES_V2 (Travis 12/24/26): JobsMetrix estimates -> marked-up public price ranges
// for the free Hipshot page (kytalyst.com/hipshot.html).
//
// Pure functions only (no Firebase) so they can be unit-tested. What leaves this file is
// publicRanges(): a low and a high per item, nothing else. It never shows cost, markup, how
// many jobs are behind a number, or any single customer's price.


const num = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const roundTo = (n, step) => Math.round(n / step) * step;

// Standard JTXD markup (12/9/26 pricing). A line stored with little or no markup is raised to
// this, so a cost can never pass through as a price.
const STD_MARKUP = { mat: 20, labor: 17, sub: 20 };
const MIN_JOBS = 3;        // fewer than this could reveal one customer's price
function linePrice(it) {
  const cost = num(it.unitCost);
  return Math.max(num(it.unitPrice), cost * (1 + num(it.markup) / 100), cost * (1 + STD_MARKUP[kind(it)] / 100));
}
function lineTotal(it) {
  const q = it.qty == null ? 1 : num(it.qty);
  return q * linePrice(it);
}
const text = it => String(it.desc || it.description || it.name || '').toLowerCase();
const unitOf = it => String(it.unit || '').toLowerCase().replace(/[^a-z]/g, '');
const isSqft = it => ['sf', 'sqft', 'sqf', 'squarefeet', 'squarefoot', 'ft'].includes(unitOf(it));
const isLf = it => ['lf', 'linft', 'linearfeet', 'linearfoot', 'lnft'].includes(unitOf(it));
const kind = it => {
  const c = String(it.costType || '').toLowerCase();
  if (c.startsWith('lab')) return 'labor';
  if (c.startsWith('sub')) return 'sub';
  if (c.startsWith('mat')) return 'mat';
  return /\blabou?r\b/.test(text(it)) ? 'labor' : 'mat';
};

const RX = {
  floor: /\b(lvp|lvt|vinyl plank|luxury vinyl|laminate|floor(ing)?)\b/,
  floorNot: /\b(tile|subfloor|floor drain|floor register|transition|baseboard|shoe|underlayment only)\b/,
  paint: /\b(paint|primer|prime)\b/,
  paintNot: /\b(cabinet|exterior|deck|door)\b/,
  base: /\b(base ?boards?|baaseboards?)\b/,
  dry: /\b(drywall|sheetrock|mud|tape|skim|patch)\b/,
  appliance: /\b(appliances?|refrigerator|fridge|range|oven|cooktop|dishwasher|microwave|hood|washer|dryer)\b/,
};
const roomType = name => {
  const n = String(name || '').toLowerCase();
  if (/kitchen/.test(n)) return 'kitchen';
  if (/\b(bath|bathroom|powder|half bath|ensuite|en-suite)\b/.test(n) || /bath/.test(n)) return 'bath';
  return null;
};

// Full remodels only: a short estimate for a kitchen or bath is a repair, not a remodel.
const MIN_LINES = { kitchen: 14, bath: 20 };
// One value per job (its middle one), and copied estimates with the same total count once.
function perJob(list) {
  const jobs = new Map();
  list.forEach(([job, v]) => jobs.set(job, (jobs.get(job) || []).concat(v)));
  return [...new Set([...jobs.values()].map(v => Math.round(median(v))))];
}

// Public ranges: middle half of what JTXD charges, plus the cushion, rounded so it can't be worked backward.
function publicRange(st, cushionPct, step) {
  if (!st || st.n < MIN_JOBS || !(st.median > 0)) return null;
  const up = 1 + cushionPct / 100;
  let lo = st.p25 * up, hi = st.p75 * up;
  if (hi - lo < st.median * 0.15) { lo = st.median * up * 0.92; hi = st.median * up * 1.08; }
  return { low: round2(Math.floor(lo / step) * step), high: round2(Math.ceil(hi / step) * step) };
}
// The extra markup lives only in the private settings doc: this repo is public, so there is no
// default here, and with no valid number nothing is published.
function cleanCushion(v) { return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 100 ? v : null; }
function publicRanges(summary, cushionPct) {
  const c = cleanCushion(cushionPct), out = {};
  const add = (id, st, step) => { const x = c === null ? null : publicRange(st, c, step); if (x) out[id] = x; };
  add('kit', summary.full.kitchen, 500);
  add('bath', summary.full.bath, 250);
  add('floor', summary.full.floor, 0.25);      // per square foot of floor, installed
  return { version: 2, area: 'St. Louis', updated: String(summary.generatedAt).slice(0, 10), prices: out };
}

function median(a) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function quantile(a, p) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y), i = (s.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
function stats(values, step) {
  const v = values.filter(x => Number.isFinite(x) && x > 0);
  if (!v.length) return null;
  const r = x => step ? roundTo(x, step) : round2(x);
  return { n: v.length, min: r(Math.min(...v)), p25: r(quantile(v, 0.25)), median: r(median(v)), p75: r(quantile(v, 0.75)), max: r(Math.max(...v)) };
}

// Per-job $/unit for one trade: median material price + median labor price
// (they are separate lines on the same area), or the all-in sub price.
function jobRate(items) {
  if (!items.length) return null;
  const by = { mat: [], labor: [], sub: [] };
  items.forEach(it => { const p = linePrice(it); if (p > 0) by[kind(it)].push(p); });
  const m = median(by.mat), l = median(by.labor), s = median(by.sub);
  if (m != null && l != null) return m + l;
  if (s != null) return s + (m || 0);
  if (l != null) return l;           // labor only (customer buys material)
  return null;                        // material only is not an installed price
}

// jobs: [{ groups: [{ name, stdGroup, items: [line…] }] }]  (items already
// flattened from direct items + every subgroup).
function summarize(jobs, opts) {
  opts = opts || {};
  const kitchens = [], baths = [], appliances = [];
  const rates = { floor: [], paint: [], base: [], dry: [] };
  let jobsWithLines = 0;
  const fullKitchens = [], fullBaths = [], installedFloor = [];
  for (const job of jobs || []) {
    const groups = (job.groups || []).filter(g => !g.stdGroup);
    const all = groups.flatMap(g => g.items || []);
    if (!all.length) continue;
    jobsWithLines++;
    for (const g of groups) {
      const t = roomType(g.name);
      if (!t) continue;
      const items = g.items || [];
      const appl = items.filter(it => RX.appliance.test(text(it)) && kind(it) === 'mat');
      const total = items.reduce((s, it) => s + lineTotal(it), 0);
      const applTotal = appl.reduce((s, it) => s + lineTotal(it), 0);
      if (t === 'kitchen') {
        const k = total - applTotal;
        if (k >= 2000) kitchens.push(k);
        if (k >= 2000 && items.length >= MIN_LINES.kitchen) fullKitchens.push([job, k]);
        if (applTotal >= 500) appliances.push(applTotal);
      } else if (total >= 1000) {
        baths.push(total);
        if (items.length >= MIN_LINES.bath) fullBaths.push([job, total]);
      }
    }
    const pick = (rx, not, unitTest) => all.filter(it => unitTest(it) && rx.test(text(it)) && !(not && not.test(text(it))));
    const floorLines = pick(RX.floor, RX.floorNot, isSqft);
    const fr = jobRate(floorLines); if (fr) rates.floor.push(fr);
    // Labor-only flooring is not an installed price, so it stays out of the public number.
    if (fr && floorLines.some(it => kind(it) !== 'labor' && linePrice(it) > 0)) installedFloor.push(fr);
    const pr = jobRate(pick(RX.paint, RX.paintNot, isSqft)); if (pr) rates.paint.push(pr);
    const br = jobRate(pick(RX.base, null, isLf)); if (br) rates.base.push(br);
    const dr = jobRate(pick(RX.dry, null, isSqft)); if (dr) rates.dry.push(dr);
  }
  return {
    version: 1,
    source: 'JobsMetrix estimates',
    priceBasis: 'customer price',
    generatedAt: opts.now || new Date().toISOString(),
    jobsScanned: (jobs || []).length,
    jobsWithLines,
    full: { kitchen: stats(perJob(fullKitchens)), bath: stats(perJob(fullBaths)), floor: stats(installedFloor) },
    packages: {
      kitchen: stats(kitchens, 100),       // per kitchen, appliances removed
      bath: stats(baths, 100),             // per bathroom
      appliances: stats(appliances, 100),  // per kitchen that listed them
    },
    rates: {
      floor: rates.floor.length ? Object.assign({ unit: 'sqft floor', basis: 'installed (material + labor)' }, stats(rates.floor)) : null,
      paint: rates.paint.length ? Object.assign({ unit: 'sqft as estimated' }, stats(rates.paint)) : null,
      baseboard: rates.base.length ? Object.assign({ unit: 'LF' }, stats(rates.base)) : null,
      drywall: rates.dry.length ? Object.assign({ unit: 'sqft as estimated' }, stats(rates.dry)) : null,
    },
  };
}

const __api = { publicRanges, publicRange, cleanCushion, MIN_JOBS, summarize, linePrice, lineTotal, jobRate, roomType, stats, median };

if (typeof module === 'object' && module.exports) module.exports = __api; else root.HipshotPrices = __api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
