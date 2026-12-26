// HIPSHOT_SHEET_V1 (Travis 12/25/26): every Hipshot price comes from JobsMetrix.
// The JTXD price sheet lives in companies/{JTXD}/settings/hipshotPricing.sheet and is edited on
// /hipshot/prices.html. Suggestions are built from JTXD's own estimates (real jobs) and the
// JobsMetrix Cost Catalog. Nothing here is a market estimate. Pure functions, unit-tested.
(function (root) {
  'use strict';
  const LEVELS = { N: 'None', L: 'Light', M: 'Mid', F: 'Full' };
  // unit: each = x quantity, house = flat, sqft = $ per house sq ft, floor = $ per floor sq ft,
  // roof = $ per roof sq ft (house sq ft / stories x 1.3). lightUnit / fullUnit override one level.
  const AREAS = [
    { name: 'Kitchen', items: [
      { id: 'kit', name: 'Kitchen', unit: 'house', per: 'per kitchen', d: { L: 'Paint cabinets, laminate counters, hardware, faucet, light', M: 'New stock cabinets, granite or quartz, backsplash, sink, lighting', F: 'Gut and redesign, layout change, plumbing and electrical moves' } },
      { id: 'app', name: 'Appliances', unit: 'house', d: { L: 'Basic range, fridge, dishwasher', M: 'Mid-grade stainless package', F: 'Upgraded package plus washer and dryer' } }] },
    { name: 'Bathrooms', items: [
      { id: 'bath', name: 'Bathroom', unit: 'house', per: 'per bathroom', d: { L: 'Vanity, toilet, fixtures, mirror, paint', M: 'New tub or shower surround, tile floor, vanity, fan', F: 'Full gut, tiled shower, new layout, plumbing moves' } }] },
    { name: 'Interior', items: [
      { id: 'floor', name: 'Flooring', unit: 'floor', qty: 'sq ft of floor', d: { L: 'Carpet or refinish existing hardwood', M: 'New LVP, installed', F: 'Tile or new hardwood, subfloor repair' } },
      { id: 'paint', name: 'Interior paint', unit: 'sqft', d: { L: 'Touch-up and a few rooms', M: 'All walls and ceilings', F: 'Walls, ceilings, trim and doors' } },
      { id: 'dry', name: 'Drywall', unit: 'house', d: { L: 'Patch holes and cracks', M: 'Larger repairs, a room or two', F: 'Rehang most of the house' } },
      { id: 'trim', name: 'Doors and trim', unit: 'house', d: { L: 'Hardware, adjust and repair doors', M: 'New interior doors and baseboard', F: 'All doors, casing, baseboard and closets' } }] },
    { name: 'Systems', items: [
      { id: 'hvac', name: 'Heating and cooling', unit: 'house', d: { L: 'Service and repair', M: 'Replace furnace or AC', F: 'Replace both plus ductwork' } },
      { id: 'wh', name: 'Water heater', unit: 'house', d: { L: 'Repair', M: 'Replace tank', F: 'Tankless' } },
      { id: 'elec', name: 'Electrical', unit: 'house', fullUnit: 'sqft', d: { L: 'Outlets, GFCIs, fixtures, smoke detectors', M: 'Panel upgrade', F: 'Full rewire' } },
      { id: 'plumb', name: 'Plumbing', unit: 'house', d: { L: 'Leaks, fixtures, shutoffs', M: 'Repipe supply lines (PEX)', F: 'Repipe supply and drains' } },
      { id: 'sewer', name: 'Sewer lateral', unit: 'house', d: { L: 'Camera scope and spot repair', M: 'Partial replacement', F: 'Full replacement to the street' } }] },
    { name: 'Exterior', items: [
      { id: 'roof', name: 'Roof', unit: 'roof', lightUnit: 'house', d: { L: 'Repairs and flashing', M: 'Tear off and reshingle', F: 'Tear off, new decking and shingles' } },
      { id: 'gut', name: 'Gutters, soffit and fascia', unit: 'house', d: { L: 'Clean and repair', M: 'New gutters and downspouts', F: 'Gutters plus soffit and fascia' } },
      { id: 'side', name: 'Siding and exterior paint', unit: 'house', d: { L: 'Repair and paint trim', M: 'Partial siding or full exterior paint', F: 'New siding' } },
      { id: 'win', name: 'Windows', unit: 'each', qty: 'windows', d: { L: 'Repair, glass, balancers, locks', M: 'Replace with vinyl', F: 'Larger, egress or custom size' } },
      { id: 'door', name: 'Exterior doors', unit: 'each', qty: 'doors', d: { L: 'Hardware, weatherstrip, paint', M: 'New steel or fiberglass door', F: 'Door with sidelights or patio door' } },
      { id: 'deck', name: 'Deck and porch', unit: 'house', d: { L: 'Boards, railings, steps', M: 'Rebuild', F: 'New deck or porch' } },
      { id: 'conc', name: 'Driveway and concrete', unit: 'house', d: { L: 'Seal and patch', M: 'Replace sections', F: 'Full replacement' } },
      { id: 'land', name: 'Yard and cleanup', unit: 'house', d: { L: 'Trim and haul', M: 'Tree work, grading, sod', F: 'Full landscape and tree removal' } }] },
    { name: 'Structure', items: [
      { id: 'fdn', name: 'Foundation and basement', unit: 'house', d: { L: 'Seal cracks, tuckpoint', M: 'Waterproofing, drain tile, sump', F: 'Wall bracing, piers, major repair' } }] }
  ];
  const ITEMS = AREAS.flatMap(a => a.items);
  const byId = id => ITEMS.find(i => i.id === id);
  const UNIT_LABEL = { each: 'each', house: 'per house', sqft: 'per house sq ft', floor: 'per floor sq ft', roof: 'per roof sq ft' };
  const unitText = (item, level) => (unitFor(item, level) === 'house' && item.per) || UNIT_LABEL[unitFor(item, level)];
  const unitFor = (item, level) => (level === 'F' && item.fullUnit) || (level === 'L' && item.lightUnit) || item.unit;
  // HIPSHOT_ROOMS_V1: each room is one bath, kitchen, etc.; only windows, doors and flooring take a count.
  const defaultQty = (item, h) => item.id === 'floor' ? Math.round(h.sqft * 0.85)
    : item.id === 'win' ? Math.max(6, Math.round(h.sqft / 110)) : item.id === 'door' ? 2 : 1;

  const SOFT = { lowPct: 0.05, highPct: 0.08, lowMin: 500, highMin: 1000 };   // permits, dumpster, cleanup
  const round500 = n => Math.round(n / 500) * 500;
  const cents = n => Math.round((n + Number.EPSILON) * 100) / 100;
  const num = v => { const x = Number(v); return Number.isFinite(x) ? x : NaN; };

  // A sheet cell is usable only with a real low and high.
  function cell(sheet, id, level) {
    const c = sheet && sheet[id] && sheet[id][level];
    if (!c) return null;
    const lo = num(c.low), hi = num(c.high);
    return lo > 0 && hi >= lo ? { low: lo, high: hi, src: String(c.src || '') } : null;
  }
  const priced = (sheet, id, level) => !!cell(sheet, id, level);

  function normalizeHouse(h) {
    const n = (v, d) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : d; };
    return { sqft: Math.max(300, n(h && h.sqft, 1400)), stories: n(h && h.stories, 1), year: n(h && h.year, 0) };
  }
  function quantity(item, house, q) {
    if (!item.qty) return 1;
    if (q === '' || q === undefined || q === null) return defaultQty(item, house);
    const v = Math.floor(Number(q));
    return Number.isFinite(v) && v >= 0 ? v : defaultQty(item, house);
  }
  function lineCost(sheet, item, level, house, q) {
    const c = cell(sheet, item.id, level), n = quantity(item, house, q);
    if (!c) return null;
    const u = unitFor(item, level);
    const m = u === 'each' ? n : u === 'sqft' ? house.sqft : u === 'floor' ? n : u === 'roof' ? (house.sqft / house.stories) * 1.3 : 1;
    return { low: cents(c.low * m), high: cents(c.high * m), qty: n };
  }
  // rooms: [{ uid, itemId, label, level, qty }]   custom: [{ uid, label, low, high }]
  // A room whose level has no JTXD price is skipped and reported, never filled with a guess.
  function estimate(sheet, { house, rooms, custom, contingency }) {
    const h = normalizeHouse(house);
    const c = [0.1, 0.15, 0.2, 0.25].includes(Number(contingency)) ? Number(contingency) : 0.15;
    const lines = [], unpriced = [];
    let low = 0, high = 0;
    for (const rm of rooms || []) {
      const item = byId(rm.itemId), level = rm.level;
      if (!item || !LEVELS[level] || level === 'N') continue;
      const label = String(rm.label || item.name).slice(0, 80);
      const r = lineCost(sheet, item, level, h, rm.qty);
      if (!r) { unpriced.push(label + ' (' + LEVELS[level] + ')'); continue; }
      low += r.low; high += r.high;
      lines.push({ uid: rm.uid, id: item.id, name: label, area: item.name, level, levelName: LEVELS[level], description: item.d[level], qty: item.qty ? r.qty : null, low: r.low, high: r.high });
    }
    for (const cu of custom || []) {
      const lo = num(cu.low), hi = num(cu.high), label = String(cu.label || '').trim().slice(0, 80);
      if (!label || !(lo > 0) || !(hi >= lo)) continue;
      low += lo; high += hi;
      lines.push({ uid: cu.uid, id: 'custom', name: label, area: 'Custom', level: 'C', levelName: 'Custom', description: '', qty: null, low: cents(lo), high: cents(hi) });
    }
    const softLow = low ? Math.max(SOFT.lowMin, low * SOFT.lowPct) : 0;
    const softHigh = high ? Math.max(SOFT.highMin, high * SOFT.highPct) : 0;
    const subLow = low + softLow, subHigh = high + softHigh;
    const totalLow = round500(subLow * (1 + c)), totalHigh = round500(subHigh * (1 + c));
    return {
      house: h, contingency: c, lines, unpriced,
      work: { low: cents(low), high: cents(high) }, soft: { low: cents(softLow), high: cents(softHigh) },
      contingencyAmount: { low: cents(subLow * c), high: cents(subHigh * c) },
      low: totalLow, high: totalHigh, hipshot: round500((totalLow + totalHigh) / 2),
      perSqft: { low: cents(totalLow / h.sqft), high: cents(totalHigh / h.sqft) },
      ageWarning: h.year && h.year < 1978 ? (h.year < 1950 ? 'pre1950' : 'pre1978') : null
    };
  }

  // ── Suggestions ───────────────────────────────────────────────────────────
  // From the JobsMetrix Cost Catalog (customer prices as listed in the catalog, Dec 2026).
  // Each shows its math so Jason can check it.
  const CATALOG = {
    roof: { M: { per: 'roof square (100 sq ft) / 100', parts: [
      ['Architectural shingles, 3 bundles x $50.38', 151.14], ['Underlayment, 1/10 of a $142.80 roll', 14.28],
      ['Starter strip, about 1/3 bundle of $65.96', 21.99], ['Ridge cap, about 1/4 bundle of $73.31', 18.33],
      ['Drip edge, 1 piece $10.64', 10.64], ['Nails, about $3', 3.00], ['Labor to install shingles, per square', 330.65]], div: 100 } },
    wh: { M: { per: 'house', parts: [['Water heater 40 gal electric', 526.80], ['Labor to install water heater', 2106.00], ['Expansion tank', 41.30]] } },
    app: { M: { per: 'house', parts: [['Refrigerator, stainless', 1740.00], ['Range, electric freestanding', 910.80], ['Dishwasher 24"', 634.80],
      ['Labor: refrigerator', 117.00], ['Labor: range', 117.00], ['Labor: dishwasher', 351.00]] } },
    land: { L: { per: 'house', parts: [['Dumpster rental', 630.00], ['Trash removal, 4 hours x $117', 468.00]] } },
    conc: { L: { per: 'house', parts: [['Driveway cleanup and reseal', 2925.00]] } },
    gut: { L: { per: 'house', parts: [['Clean gutters, 2 to 3 hours x $117', 292.50]] } },
    hvac: { L: { per: 'house', parts: [['HVAC clean and check', 162.00], ['A repair hour', 117.00]] } },
    fdn: { L: { per: 'house', parts: [['Hydraulic cement crack repair, about 20 lin ft x ($16.08 + $28.75)', 896.60]] } }
  };
  const SPREAD = 0.08;   // a recipe is one number; give it a +/- 8% range
  function catalogCell(c) {
    const total = c.parts.reduce((s, p) => s + p[1], 0) / (c.div || 1);
    const step = total < 50 ? 0.05 : total < 1000 ? 10 : 50;
    return { low: cents(Math.floor(total * (1 - SPREAD) / step) * step), high: cents(Math.ceil(total * (1 + SPREAD) / step) * step),
      src: 'Catalog: ' + c.parts.map(p => p[0]).join(' + ') + (c.div ? ' (per square / 100)' : '') };
  }

  // Area matching for JTXD estimate lines. A job's total for an area is the sum of its matching lines.
  const AREA_RX = {
    dry: /\b(drywall|sheetrock|mud|tape)\b/i, trim: /\b(trim|baseboards?|casing|interior doors?|prehung|door slab)\b/i,
    hvac: /\b(hvac|furnace|condenser|air condition|a\/c|duct|register|thermostat)\b/i, elec: /\b(electrical|panel|outlets?|switch(es)?|gfci|breaker|light|fan|smoke)\b/i,
    plumb: /\b(plumb|pex|drain|faucet|toilet|supply line|shutoff|p-trap|valve)\b/i, sewer: /\b(sewer|lateral)\b/i,
    gut: /\b(gutters?|soffit|fascia|downspouts?)\b/i, side: /\b(siding|power wash)\b/i, deck: /\b(deck|porch|railing)\b/i,
    conc: /\b(concrete|driveway|sidewalk|flatwork)\b/i, land: /\b(landscap|mulch|yard|sod|tree|haul|dumpster|clean ?up|trash)\b/i,
    fdn: /\b(foundation|waterproof|tuckpoint|sump|crack repair)\b/i
  };
  const EACH_RX = { win: /\bwindows?\b/i, door: /\b(exterior door|entry door|front door|storm door|patio door|back door)\b/i };
  const NOT_EACH = /\b(screen|blind|casing|sill|trim|paint|knob|lock|deadbolt|hardware)\b/i;
  // Rough level midpoints, used only to decide which level a JTXD number belongs to. Never shown.
  const SCALE = { dry: [650, 2750, 10500], trim: [1000, 4250, 9000], hvac: [900, 6250, 14000], elec: [1250, 3750, 0], plumb: [900, 6500, 15000],
    sewer: [2750, 7500, 15000], gut: [400, 1850, 4750], side: [2750, 8500, 21000], deck: [1250, 7000, 18500], conc: [750, 5000, 12000],
    land: [650, 2750, 8500], fdn: [1500, 8500, 27500], win: [250, 875, 1850], door: [500, 1850, 3750] };
  function closestLevel(id, median) {
    const s = SCALE[id]; let best = null, d = Infinity;
    ['L', 'M', 'F'].forEach((lv, i) => { if (!s[i]) return; const x = Math.abs(Math.log(median / s[i])); if (x < d) { d = x; best = lv; } });
    return best;
  }
  // jobs: [{ groups: [{ name, stdGroup, items }] }]; P: the HipshotPrices module (same logic as the public feed).
  function areaStats(jobs, P) {
    const per = {};
    for (const job of jobs || []) {
      const all = (job.groups || []).filter(g => !g.stdGroup).flatMap(g => g.items || []);
      const text = it => String(it.desc || it.description || it.name || '');
      for (const id in AREA_RX) {
        const t = all.filter(it => AREA_RX[id].test(text(it))).reduce((s, it) => s + P.lineTotal(it), 0);
        if (t >= 100) (per[id] = per[id] || []).push(t);
      }
      for (const id in EACH_RX) {
        all.filter(it => EACH_RX[id].test(text(it)) && !NOT_EACH.test(text(it))).forEach(it => { const p = P.linePrice(it); if (p >= 50) (per[id] = per[id] || []).push(p); });
      }
    }
    const out = {};
    for (const id in per) { const st = P.stats(per[id], id === 'win' || id === 'door' ? 10 : 50); if (st) out[id] = st; }
    return out;
  }

  // Builds a suggested sheet. summary = HipshotPrices.summarize(jobs); area = areaStats(jobs, P).
  // cushionPct (settings/hipshotPricing) is added on top, the same as the public feed.
  function suggest(summary, area, cushionPct, minJobs) {
    const min = minJobs || 3, out = {}, up = 1 + (Number(cushionPct) > 0 ? Number(cushionPct) : 0) / 100;
    const r = (x, big) => big ? Math.round(x / 50) * 50 : cents(x);
    const put = (id, lv, low, high, src) => { if (low > 0 && high >= low) { const big = high * up >= 1000; (out[id] = out[id] || {})[lv] = { low: r(low * up, big), high: r(high * up, big), src: src + (up > 1 ? ' + ' + cushionPct + '% hipshot cushion' : '') }; } };
    const jobsTxt = n => 'JTXD estimates, ' + n + ' job' + (n === 1 ? '' : 's');
    const band = (id, lv, st, label) => { if (st && st.n >= min) put(id, lv, st.p25, st.p75, jobsTxt(st.n) + (label ? ', ' + label : '')); };
    const f = (summary && summary.full) || {}, pk = (summary && summary.packages) || {};
    band('kit', 'M', f.kitchen, 'full remodels');
    if (f.kitchen && f.kitchen.n >= min) put('kit', 'F', f.kitchen.p75, f.kitchen.max, jobsTxt(f.kitchen.n) + ', top of full remodels');
    if (pk.kitchen && pk.kitchen.n >= min) put('kit', 'L', pk.kitchen.min, pk.kitchen.p25, jobsTxt(pk.kitchen.n) + ', smaller kitchens');
    band('bath', 'M', f.bath, 'full remodels');
    if (f.bath && f.bath.n >= min) put('bath', 'F', f.bath.p75, f.bath.max, jobsTxt(f.bath.n) + ', top of full remodels');
    if (pk.bath && pk.bath.n >= min) put('bath', 'L', pk.bath.min, pk.bath.p25, jobsTxt(pk.bath.n) + ', smaller baths');
    band('floor', 'M', f.floor, 'installed per floor sq ft');
    band('app', 'M', pk.appliances, 'appliance packages');
    for (const id in area) {
      const st = area[id]; if (!st || st.n < min) continue;
      const lv = closestLevel(id, st.median); if (!lv) continue;
      band(id, lv, st, (id === 'win' || id === 'door') ? 'price per unit' : 'job totals');
    }
    for (const id in CATALOG) for (const lv in CATALOG[id]) if (!(out[id] && out[id][lv])) { const c = catalogCell(CATALOG[id][lv]); put(id, lv, c.low, c.high, c.src); }
    return out;
  }

  const api = { LEVELS, AREAS, ITEMS, byId, UNIT_LABEL, unitFor, unitText, cell, priced, normalizeHouse, quantity, lineCost, estimate, CATALOG, catalogCell, areaStats, suggest, closestLevel };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.HipshotCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
