// Hipshot builder: walk-through renovation calculator.
// Prices are DRAFT St. Louis area installed costs (labor + materials), Dec 2026,
// to be confirmed by JTXD Contracting. Edit PRICE_VERSION when they change.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HipshotBuilder = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const DRAFT_VERSION = 'Draft St. Louis pricing · Dec 2026';
  let PRICE_VERSION = DRAFT_VERSION;
  // Live pricing from JobsMetrix (JTXD Contracting's own estimates, customer price).
  const LIVE_URL = 'https://us-central1-kytrac-72d91.cloudfunctions.net/hipshotPrices';
  // unit: each = × quantity · house = flat · sqft = $/house sq ft · floor = $/floor sq ft (starts at 85% of house) · roof = $/roof sq ft
  // Each level: [low, high, description]
  const AREAS = [
    { name: 'Kitchen', items: [
      { id: 'kit', name: 'Kitchen', unit: 'house',
        L: [4000, 8000, 'Paint cabinets, laminate counters, hardware, faucet, light'],
        M: [15000, 28000, 'New stock cabinets, granite or quartz, backsplash, sink, lighting'],
        F: [30000, 55000, 'Gut and redesign, layout change, plumbing and electrical moves'] },
      { id: 'app', name: 'Appliances', unit: 'house',
        L: [2500, 4000, 'Basic range, fridge, dishwasher'],
        M: [4500, 7500, 'Mid-grade stainless package with microwave'],
        F: [8000, 15000, 'Upgraded package plus washer and dryer'] }] },
    { name: 'Bathrooms', items: [
      { id: 'bath', name: 'Bathrooms', unit: 'each', qty: 'baths', defaultQty: h => Math.max(1, Math.ceil(h.baths)),
        L: [2500, 5000, 'Vanity, toilet, fixtures, mirror, paint'],
        M: [7000, 13000, 'New tub or shower surround, tile floor, vanity, fan'],
        F: [14000, 25000, 'Full gut, tiled shower, new layout, plumbing moves'] }] },
    { name: 'Interior', items: [
      { id: 'floor', name: 'Flooring', unit: 'floor', qty: 'sq ft of floor', qtyNote: 'Starts at most of the house. Change it if you\'re only doing some rooms.', defaultQty: h => Math.round(h.sqft * 0.85),
        L: [3, 6, 'Carpet or refinish existing hardwood'],
        M: [5.5, 8.5, 'New LVP, installed'],
        F: [9, 15, 'Tile or new hardwood, subfloor repair'] },
      { id: 'paint', name: 'Interior paint', unit: 'sqft',
        L: [1, 1.75, 'Touch-up and a few rooms'],
        M: [2.5, 4, 'All walls and ceilings'],
        F: [4, 6.5, 'Walls, ceilings, trim and doors'] },
      { id: 'dry', name: 'Drywall', unit: 'house',
        L: [300, 1000, 'Patch holes and cracks'],
        M: [1500, 4000, 'Larger repairs, a room or two'],
        F: [6000, 15000, 'Rehang most of the house'] },
      { id: 'trim', name: 'Doors and trim', unit: 'house',
        L: [500, 1500, 'Hardware, adjust and repair doors'],
        M: [2500, 6000, 'New interior doors and baseboard'],
        F: [6000, 12000, 'All doors, casing, baseboard and closets'] }] },
    { name: 'Systems', items: [
      { id: 'hvac', name: 'Heating and cooling', unit: 'house',
        L: [300, 1500, 'Service and repair'],
        M: [4500, 8000, 'Replace furnace or AC'],
        F: [10000, 18000, 'Replace both plus ductwork'] },
      { id: 'wh', name: 'Water heater', unit: 'house',
        L: [200, 600, 'Repair'],
        M: [1600, 2800, 'Replace tank'],
        F: [3500, 6000, 'Tankless'] },
      { id: 'elec', name: 'Electrical', unit: 'house', fullUnit: 'sqft',
        L: [500, 2000, 'Outlets, GFCIs, fixtures, smoke detectors'],
        M: [2500, 5000, 'Panel upgrade'],
        F: [9, 16, 'Full rewire'] },
      { id: 'plumb', name: 'Plumbing', unit: 'house',
        L: [300, 1500, 'Leaks, fixtures, shutoffs'],
        M: [4000, 9000, 'Repipe supply lines (PEX)'],
        F: [10000, 20000, 'Repipe supply and drains'] },
      { id: 'sewer', name: 'Sewer lateral', unit: 'house',
        L: [1500, 4000, 'Camera scope and spot repair'],
        M: [5000, 10000, 'Partial replacement'],
        F: [10000, 20000, 'Full replacement to the street'] }] },
    { name: 'Exterior', items: [
      { id: 'roof', name: 'Roof', unit: 'roof', lightUnit: 'house',
        L: [500, 2500, 'Repairs and flashing'],
        M: [5, 7.5, 'Tear off and reshingle'],
        F: [7.5, 11, 'Tear off, new decking and shingles'] },
      { id: 'gut', name: 'Gutters, soffit and fascia', unit: 'house',
        L: [200, 600, 'Clean and repair'],
        M: [1200, 2500, 'New gutters and downspouts'],
        F: [3000, 6500, 'Gutters plus soffit and fascia'] },
      { id: 'side', name: 'Siding and exterior paint', unit: 'house',
        L: [1500, 4000, 'Repair and paint trim'],
        M: [5000, 12000, 'Partial siding or full exterior paint'],
        F: [14000, 28000, 'New siding'] },
      { id: 'win', name: 'Windows', unit: 'each', qty: 'windows', defaultQty: h => Math.max(6, Math.round(h.sqft / 110)),
        L: [150, 350, 'Repair, glass, balancers, locks'],
        M: [650, 1100, 'Replace with vinyl'],
        F: [1200, 2500, 'Larger, egress or custom size'] },
      { id: 'door', name: 'Exterior doors', unit: 'each', qty: 'doors', defaultQty: () => 2,
        L: [300, 700, 'Hardware, weatherstrip, paint'],
        M: [1200, 2500, 'New steel or fiberglass door'],
        F: [2500, 5000, 'Door with sidelights or patio door'] },
      { id: 'deck', name: 'Deck and porch', unit: 'house',
        L: [500, 2000, 'Boards, railings, steps'],
        M: [4000, 10000, 'Rebuild'],
        F: [12000, 25000, 'New deck or porch'] },
      { id: 'conc', name: 'Driveway and concrete', unit: 'house',
        L: [300, 1200, 'Seal and patch'],
        M: [3000, 7000, 'Replace sections'],
        F: [8000, 16000, 'Full replacement'] },
      { id: 'land', name: 'Yard and cleanup', unit: 'house',
        L: [300, 1000, 'Trim and haul'],
        M: [1500, 4000, 'Tree work, grading, sod'],
        F: [5000, 12000, 'Full landscape and tree removal'] }] },
    { name: 'Structure', items: [
      { id: 'fdn', name: 'Foundation and basement', unit: 'house',
        L: [500, 2500, 'Seal cracks, tuckpoint'],
        M: [5000, 12000, 'Waterproofing, drain tile, sump'],
        F: [15000, 40000, 'Wall bracing, piers, major repair'] }] }
  ];
  const ITEMS = AREAS.flatMap(a => a.items);
  ITEMS.forEach(it => { it.source = 'market'; it.draft = { L: it.L.slice(), M: it.M.slice(), F: it.F.slice() }; });
  // Items that can carry real JTXD prices from JobsMetrix. It sends one marked-up low and
  // high per item (kitchen, per bath, per floor sq ft) and nothing about cost.
  const LIVE_IDS = ['kit', 'bath', 'floor'];
  // Only Mid is a real JTXD price. Light and Full stay market estimates until Jason sets them.
  const sourceOf = (item, level) => item.source === 'jobsmetrix' && level === 'M' ? 'jobsmetrix' : 'market';
  const LEVELS = { N: 'None', L: 'Light', M: 'Mid', F: 'Full' };
  const SOFT = { lowPct: 0.05, highPct: 0.08, lowMin: 500, highMin: 1000 };
  const round500 = n => Math.round(n / 500) * 500;
  const cents = n => Math.round((n + Number.EPSILON) * 100) / 100;

  function normalizeHouse(h) {
    const n = (v, d) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : d; };
    return { sqft: Math.max(300, n(h && h.sqft, 1400)), baths: n(h && h.baths, 1), stories: n(h && h.stories, 1), year: n(h && h.year, 0) };
  }
  function quantity(item, house, qty) {
    if (!item.qty) return 1;
    const q = qty && qty[item.id];
    if (q === '' || q === undefined || q === null) return item.defaultQty(house);
    const v = Math.floor(Number(q));
    return Number.isFinite(v) && v >= 0 ? v : item.defaultQty(house);
  }
  function lineCost(item, level, house, qty) {
    if (!level || level === 'N' || !item[level]) return { low: 0, high: 0, qty: quantity(item, house, qty) };
    const [lo, hi] = item[level];
    let unit = item.unit;
    if (level === 'F' && item.fullUnit) unit = item.fullUnit;
    if (level === 'L' && item.lightUnit) unit = item.lightUnit;
    const q = quantity(item, house, qty);
    const m = unit === 'each' ? q : unit === 'sqft' ? house.sqft : unit === 'floor' ? q
      : unit === 'roof' ? (house.sqft / house.stories) * 1.3 : 1;
    return { low: cents(lo * m), high: cents(hi * m), qty: q };
  }
  function estimate({ house, levels, qty, contingency }) {
    const h = normalizeHouse(house);
    const c = [0.1, 0.15, 0.2, 0.25].includes(Number(contingency)) ? Number(contingency) : 0.15;
    const lines = [];
    let low = 0, high = 0;
    for (const item of ITEMS) {
      const level = (levels && levels[item.id]) || 'N';
      if (level === 'N' || !LEVELS[level]) continue;
      const r = lineCost(item, level, h, qty);
      low += r.low; high += r.high;
      lines.push({ id: item.id, source: sourceOf(item, level), name: item.name, level, levelName: LEVELS[level], description: item[level][2], qty: item.qty ? r.qty : null, low: r.low, high: r.high });
    }
    const softLow = low ? Math.max(SOFT.lowMin, low * SOFT.lowPct) : 0;
    const softHigh = high ? Math.max(SOFT.highMin, high * SOFT.highPct) : 0;
    const subLow = low + softLow, subHigh = high + softHigh;
    const totalLow = round500(subLow * (1 + c)), totalHigh = round500(subHigh * (1 + c));
    return {
      house: h, contingency: c, lines,
      work: { low: cents(low), high: cents(high) },
      soft: { low: cents(softLow), high: cents(softHigh) },
      contingencyAmount: { low: cents(subLow * c), high: cents(subHigh * c) },
      low: totalLow, high: totalHigh,
      hipshot: round500((totalLow + totalHigh) / 2),
      perSqft: { low: cents(totalLow / h.sqft), high: cents(totalHigh / h.sqft) },
      ageWarning: h.year && h.year < 1978 ? (h.year < 1950 ? 'pre1950' : 'pre1978') : null,
      priceVersion: PRICE_VERSION
    };
  }
  // Swap in live JTXD ranges for Mid. Returns the ids it updated.
  function applyLivePrices(data) {
    resetPrices();
    const live = data && typeof data === 'object' && data.version === 2 && data.prices;
    if (!live) return [];
    const done = [];
    for (const id of LIVE_IDS) {
      const item = ITEMS.find(i => i.id === id), lo = Number(live[id] && live[id].low), hi = Number(live[id] && live[id].high);
      if (!(lo > 0) || !(hi >= lo)) continue;
      item.M = [lo, hi, item.draft.M[2]];
      item.source = 'jobsmetrix';
      done.push(id);
    }
    if (done.length) PRICE_VERSION = 'JTXD pricing (' + String(data.updated || '').slice(0, 10) + ') + market estimates';
    return done;
  }
  function resetPrices() {
    ITEMS.forEach(it => { it.L = it.draft.L.slice(); it.M = it.draft.M.slice(); it.F = it.draft.F.slice(); it.source = 'market'; });
    PRICE_VERSION = DRAFT_VERSION;
  }
  // Fetch live pricing; on any failure the draft prices stay in place.
  async function loadLivePrices(fetchFn, url) {
    const f = fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!f) return [];
    try {
      const r = await f(url || LIVE_URL, { headers: { Accept: 'application/json' } });
      if (!r || !r.ok) return [];
      return applyLivePrices(await r.json());
    } catch (_) { return []; }
  }
  return { AREAS, ITEMS, LEVELS, LIVE_URL, get PRICE_VERSION() { return PRICE_VERSION; }, estimate, sourceOf, lineCost, quantity, applyLivePrices, resetPrices, loadLivePrices };
});
