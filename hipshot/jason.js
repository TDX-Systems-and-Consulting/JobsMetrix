/* HIPSHOT_JASON_V1 — Jason Hudson's Hipshot method (Hipshot Development Package, Dec 26, 2026).
 * Category allowances, customer-facing (not job cost). Sum the categories, round UP, then add a
 * flat spread ($10K or $15K, not a percentage) for the high end. Permits, dumpsters and routine
 * job expenses are already inside his allowances, so there is no separate soft-cost line.
 * Browser global HipshotJason, and module.exports for Node tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HipshotJason = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const num = v => { const n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? n : 0; };
  const ceilTo = (n, step) => step > 0 ? Math.ceil(Math.max(0, n) / step) * step : n;
  const money = n => '$' + Math.round(n).toLocaleString('en-US');

  // Jason's numbers. Each can be overridden later from settings/hipshotPricing.jasonRates.
  const DEFAULT_RATES = {
    cabinet: { C: { mat: 400, labor: 200 }, M: { mat: 550, labor: 200 }, H: { mat: 1000, labor: 200 } }, // H labor is OPEN (provisional)
    cabinetRepaint: { mat: 50, labor: 200 },
    stone: { C: 75, M: 75, H: 150 },
    appliances: 5000,
    bath: { C: [7000, 8000], M: [9000, 12000], H: [12000, 18000] },
    bathPart: { toilet: 500, vanityC: 500, vanityM: 800, floor: 500, roundTo: 1000 },
    paintFloor: { min: 8000, minSqft: 1000, step: 1000, perSqft: 100, plateau: 16000, plateauEnd: 2000 },
    hardwoodPer1000: 2000,
    roof: { standard: [10000, 10000], complex: [15000, 20000] },
    hvac: { both: [7000, 9000], furnace: [4000, 5000], ac: [4000, 6000], boiler: [20000, 20000] },
    panel: 5000, rewire: 15000, lateral: 10000, stack: 10000, waterHeater: 2500,
    foundation: [2000, 20000], lead: 5000, leadBeforeYear: 1971,
  };
  function rates(over) {
    const r = JSON.parse(JSON.stringify(DEFAULT_RATES));
    if (over && typeof over === 'object') for (const k of Object.keys(over)) if (k in r) r[k] = over[k];
    return r;
  }

  // Paint and flooring each: $8K up to 1,000 sq ft, +$1K per 100 sq ft (partial 100s round up),
  // held at $16K from 1,800 through 2,000 sq ft, then +$1K per 100 sq ft again.
  function paintFloor(sqft, R) {
    const p = (R || DEFAULT_RATES).paintFloor, s = Math.max(0, num(sqft));
    if (s <= p.minSqft) return p.min;
    if (s <= p.plateauEnd) return Math.min(p.plateau, p.min + Math.ceil((s - p.minSqft) / p.perSqft) * p.step);
    return p.plateau + Math.ceil((s - p.plateauEnd) / p.perSqft) * p.step;
  }

  const andList = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  const GRADE = { C: 'Contractor-grade', M: 'Midgrade', H: 'Higher-end' };
  const GROUPS = ['Exterior', 'Interior', 'Mechanical', 'Basement'];

  // Catalog: what Jason can add. calc(opts, house, R) -> { amount, guide:[lo,hi]|null, scope, flag? }
  const KINDS = {
    paint: { name: 'Painting', group: 'Interior', calc(o, h, R) { const s = num(o.sqft) || h.sqft; return { amount: paintFloor(s, R), scope: 'painting', note: s.toLocaleString() + ' sq ft' }; } },
    floor: { name: 'Flooring', group: 'Interior', calc(o, h, R) {
      const s = num(o.sqft) || h.sqft; let a = paintFloor(s, R), scope = 'flooring';
      if (o.hardwood) { a += ceilTo(R.hardwoodPer1000 * s / 1000, 500); scope = 'hardwood flooring'; }
      return { amount: a, scope, note: s.toLocaleString() + ' sq ft' + (o.hardwood ? ' · hardwood add is provisional' : ''), flag: o.hardwood ? 'Hardwood scaling is OPEN in Jason\'s guide' : '' };
    } },
    kitchen: { name: 'Kitchen', group: 'Interior', calc(o, h, R) {
      const g = GRADE[o.grade] ? o.grade : 'C', n = Math.max(0, Math.round(num(o.cabinets)));
      let a = 0; const bits = [];
      if (o.repaint) { a += n * (R.cabinetRepaint.mat + R.cabinetRepaint.labor); bits.push('cabinet repaint'); }
      else a += n * (R.cabinet[g].mat + R.cabinet[g].labor);
      let counter = 0;
      if (o.counter === 'stone') { counter = num(o.counterSqft) * R.stone[g]; bits.push('stone countertops'); }
      else if (o.counter === 'laminate') { counter = num(o.laminate); bits.push('laminate countertops'); }
      a += counter;
      if (o.backsplash) { a += counter; bits.push('backsplash'); }
      if (o.appliances) { a += R.appliances; bits.push('appliances'); }
      const scope = o.repaint ? 'kitchen refresh (' + andList(bits) + ')' : GRADE[g].toLowerCase() + ' kitchen renovation' + (bits.length ? ' with ' + andList(bits) : '');
      const flag = [g === 'H' ? 'Higher-end kitchen prices are provisional' : '', o.counter === 'laminate' && !num(o.laminate) ? 'Laminate countertop $ not entered' : '', !n ? 'Enter the cabinet count' : ''].filter(Boolean).join(' · ');
      return { amount: a, scope, note: n + ' cabinets', flag };
    } },
    bath: { name: 'Full bathroom', group: 'Interior', calc(o, h, R) {
      const g = GRADE[o.grade] ? o.grade : 'C', guide = R.bath[g];
      const what = { C: 'full bathroom renovation, contractor-grade finishes', M: 'full bathroom renovation with tile surround', H: 'full bathroom renovation with tile surround, floor and walls' }[g];
      return { amount: guide[1], guide, scope: what };
    } },
    bathPart: { name: 'Bathroom updates', group: 'Interior', calc(o, h, R) {
      const p = R.bathPart; let a = 0; const bits = [];
      if (o.toilet) { a += p.toilet; bits.push('toilet'); }
      if (o.vanity === 'C' || o.vanity === 'M') { a += o.vanity === 'M' ? p.vanityM : p.vanityC; bits.push('vanity'); }
      if (o.floor) { a += p.floor; bits.push('flooring'); }
      if (o.mirror) bits.push('mirror');
      return { amount: ceilTo(a, p.roundTo), scope: 'bathroom updates' + (bits.length ? ' (' + andList(bits) + ')' : ''), flag: a ? '' : 'Pick what is being replaced' };
    } },
    roof: { name: 'Roof', group: 'Exterior', calc(o, h, R) { const t = o.type === 'complex' ? 'complex' : 'standard'; const guide = R.roof[t]; return { amount: guide[1], guide: guide[0] === guide[1] ? null : guide, scope: t === 'complex' ? 'roof replacement (flat or multilevel)' : 'roof replacement' }; } },
    hvac: { name: 'Furnace / A/C', group: 'Mechanical', calc(o, h, R) {
      const w = R.hvac[o.what] ? o.what : 'both', guide = R.hvac[w];
      const scope = { both: 'furnace and A/C replacement', furnace: 'furnace replacement', ac: 'A/C unit replacement', boiler: 'boiler conversion to forced air with ductwork' }[w];
      return { amount: guide[1], guide: guide[0] === guide[1] ? null : guide, scope, flag: w === 'boiler' ? 'Boiler conversion is $20K and up; more stories cost more' : '' };
    } },
    waterHeater: { name: 'Water heater', group: 'Mechanical', calc(o, h, R) { return { amount: R.waterHeater, scope: 'water heater replacement' }; } },
    panel: { name: 'Electrical panel', group: 'Mechanical', calc(o, h, R) { return { amount: R.panel, scope: 'electrical panel replacement' }; } },
    rewire: { name: 'Whole-house rewire', group: 'Mechanical', calc(o, h, R) { return { amount: R.rewire, scope: 'whole-house rewire' }; } },
    stack: { name: 'Plumbing stack', group: 'Mechanical', calc(o, h, R) { return { amount: R.stack, scope: 'plumbing stack replacement' }; } },
    lateral: { name: 'Sewer lateral', group: 'Exterior', calc(o, h, R) { return { amount: R.lateral, scope: 'sewer lateral replacement' }; } },
    foundation: { name: 'Foundation', group: 'Exterior', manual: true, calc(o, h, R) { return { amount: 0, guide: R.foundation, scope: 'foundation repair', flag: 'Price it from the photos ($2K to $20K+)' }; } },
    lead: { name: 'Lead-safe allowance', group: 'Interior', calc(o, h, R) { return { amount: R.lead, scope: 'lead-safe work for wall openings', flag: 'Jason\'s pre-' + R.leadBeforeYear + ' rule, not a legal cutoff' }; } },
    cleanout: { name: 'Major cleanout', group: 'Interior', manual: true, calc() { return { amount: 0, scope: 'major cleanout', flag: 'Enter the cleanout $' }; } },
    drywall: { name: 'Extensive drywall', group: 'Interior', manual: true, calc() { return { amount: 0, scope: 'drywall repair', flag: 'Enter the drywall $ from what you see' }; } },
    custom: { name: 'Custom line', group: 'Interior', manual: true, calc() { return { amount: 0, scope: '' }; } },
  };

  function normalizeHouse(h) {
    h = h || {};
    const sqft = Math.min(20000, Math.max(300, Math.round(num(h.sqft)) || 1400));
    const year = Math.round(num(h.year));
    return { sqft, stories: Math.min(4, Math.max(1, Math.round(num(h.stories)) || 1)), year: year >= 1700 && year <= 2100 ? year : null };
  }

  // One line: the calc gives a suggestion; Jason's typed amount wins.
  function lineValue(line, house, R) {
    const k = KINDS[line.kind] || KINDS.custom;
    const c = k.calc(line.opts || {}, house, R);
    const typed = line.amount === '' || line.amount == null ? null : num(line.amount);
    const each = typed != null ? typed : c.amount;
    const times = Math.max(1, Math.round(num(line.times)) || 1);
    const typedScope = String(line.scope || '').trim();
    const scopeBase = typedScope || c.scope || String(line.label || '').trim().toLowerCase();
    return { suggested: c.amount, guide: c.guide || null, each, times, total: each * times, overridden: typed != null && typed !== c.amount,
      scope: scopeBase + (times > 1 && !typedScope ? ' (' + times + ')' : ''), note: c.note || '', flag: c.flag || '' };
  }

  // A section: subtotal, rounded up, plus the flat spread.
  function sectionValue(sec, house, R) {
    const lines = (sec.lines || []).map(l => Object.assign({ uid: l.uid, label: l.label, group: l.group || (KINDS[l.kind] || KINDS.custom).group, kind: l.kind }, lineValue(l, house, R)));
    const subtotal = lines.reduce((s, l) => s + l.total, 0);
    const roundTo = [1000, 5000].includes(num(sec.roundTo)) ? num(sec.roundTo) : 5000;
    const low = subtotal > 0 ? ceilTo(subtotal, roundTo) : 0;
    const spread = sec.spread === '' || sec.spread == null ? defaultSpread(low, sec.optional) : Math.max(0, num(sec.spread));
    const groups = [];
    for (const l of lines) { let g = groups.find(x => x.name === l.group); if (!g) groups.push(g = { name: l.group, lines: [] }); g.lines.push(l); }
    for (const g of groups) {
      const auto = sentence(g.lines.filter(l => l.total > 0 || l.scope).map(l => l.scope));
      const over = sec.groupText && typeof sec.groupText[g.name] === 'string' && sec.groupText[g.name].trim();
      g.auto = auto; g.text = over || auto; g.edited = !!over;
    }
    const flags = lines.filter(l => l.flag || (l.total === 0)).map(l => (l.label || 'Line') + ': ' + (l.flag || 'no amount yet'));
    return { uid: sec.uid, name: sec.name, optional: !!sec.optional, lines, groups, subtotal, roundTo, low, spread, high: low ? low + spread : 0, flags };
  }
  // Under $100K Jason adds $10K-$15K; at $100K+ he starts at $15K and may add more. Optional scopes: $5K (Bon Oak).
  function defaultSpread(low, optional) { return optional ? 5000 : (low >= 100000 ? 15000 : 10000); }

  function sentence(parts) {
    const p = parts.map(s => String(s).trim()).filter(Boolean);
    if (!p.length) return '';
    const list = p.length === 1 ? p[0] : p.slice(0, -1).join(', ') + (p.length > 2 ? ',' : '') + ' and ' + p[p.length - 1];
    return list.charAt(0).toUpperCase() + list.slice(1) + '.';
  }

  function hipshot(state, rateOver) {
    const R = rates(rateOver), house = normalizeHouse(state.house);
    const sections = (state.sections || []).map(s => sectionValue(s, house, R));
    const base = sections.filter(s => !s.optional && s.low);
    const low = base.reduce((a, s) => a + s.low, 0), high = base.reduce((a, s) => a + s.high, 0);
    const leadHint = house.year && house.year < R.leadBeforeYear && !(state.sections || []).some(s => (s.lines || []).some(l => l.kind === 'lead'));
    return { house, sections, low, high, leadHint };
  }

  function customerText(r, title) {
    const out = [title || 'Preliminary renovation budget', ''];
    r.sections.filter(s => s.low).forEach((s, i) => {
      out.push(String(i + 1).padStart(2, '0') + ' ' + (s.name || (s.optional ? 'Optional work' : 'Base renovation')));
      s.groups.filter(g => g.text).forEach(g => out.push(g.name + ': ' + g.text));
      out.push('Section total: ' + money(s.low) + ' - ' + money(s.high), '');
    });
    out.push('We recommend using the high end of this range when evaluating your purchase. This is a preliminary estimate subject to an on-site evaluation, confirmed scope and final selections. JTXD Contracting.');
    return out.join('\n');
  }

  return { DEFAULT_RATES, rates, paintFloor, KINDS, GROUPS, GRADE, normalizeHouse, lineValue, sectionValue, defaultSpread, sentence, hipshot, customerText, money, ceilTo };
});
