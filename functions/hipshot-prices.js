// HIPSHOT_PRICES_V1: turns JobsMetrix estimates into aggregated CUSTOMER prices
// for the KYTALYST Hipshot builder (kytalyst.com/hipshot.html).
//
// Pure functions only (no Firebase) so they can be unit-tested. index.js reads
// the estimates and calls summarize(). The output carries no job names,
// addresses, costs or margins: only customer-price statistics and counts.
'use strict';

const num = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const roundTo = (n, step) => Math.round(n / step) * step;

// Customer unit price: stored unitPrice, else unitCost × (1 + markup/100).
function linePrice(it) {
  const up = num(it.unitPrice);
  if (up > 0) return up;
  return num(it.unitCost) * (1 + num(it.markup) / 100);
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
        if (applTotal >= 500) appliances.push(applTotal);
      } else if (total >= 1000) {
        baths.push(total);
      }
    }
    const pick = (rx, not, unitTest) => all.filter(it => unitTest(it) && rx.test(text(it)) && !(not && not.test(text(it))));
    const fr = jobRate(pick(RX.floor, RX.floorNot, isSqft)); if (fr) rates.floor.push(fr);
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

module.exports = { summarize, linePrice, lineTotal, jobRate, roomType, stats, median };
