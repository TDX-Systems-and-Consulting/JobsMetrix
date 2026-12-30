/* HIPSHOT_JASON_V1 + HIPSHOT_MULTI_V1 — Jason Hudson's Hipshot method
 * (Hipshot Development Package and Follow-Up Questions, Dec 26, 2026).
 * Category allowances, customer-facing (not job cost).
 *  - Single-family ("flat"): sum the categories, round UP, add a flat $10K-$15K for the high end.
 *  - Multifamily ("items"): low = sum of each item's low, high = sum of each item's high, plus a
 *    small allowance per unit ($2K-$5K) when needed. Building-wide uncertainty lives in the
 *    building section; it is never multiplied by the unit count. Units add up in a cumulative summary.
 * Permits, dumpsters and routine job expenses are inside his allowances (no soft-cost line).
 * Browser global HipshotJason, and module.exports for Node tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HipshotJason = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const num = v => { const n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? n : 0; };
  const blank = v => v === '' || v == null;
  const ceilTo = (n, step) => step > 0 ? Math.ceil(Math.max(0, n) / step) * step : n;
  const money = n => '$' + Math.round(n).toLocaleString('en-US');
  const span = (lo, hi) => hi > lo ? money(lo) + ' - ' + money(hi) : money(lo);
  const andList = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];

  // Jason's numbers. Each can be overridden later from settings/hipshotPricing.jasonRates.
  const DEFAULT_RATES = {
    cabinet: { C: { mat: 400, labor: 200 }, M: { mat: 550, labor: 200 }, H: { mat: 1000, labor: 200 } }, // H labor is OPEN (provisional)
    cabinetRepaint: { mat: 50, labor: 200 },
    stone: { C: 75, M: 75, H: 150 },
    appliances: 5000,
    bath: { C: [7000, 8000], M: [9000, 12000], H: [12000, 18000] },
    halfBath: { C: [3000, 4000], M: [4000, 5000], H: [5000, 6000] }, // Travis 12/28/26
    lighting: { C: 5000, M: 5000, H: 7500 }, // Jason 12/28/26: lighting + mirrors, whole house
    bathPart: { toilet: 400, vanityC: 500, vanityM: 800, floor: 500, surround: 3000, surroundCeiling: 4000, mirror: 0, light: 0, roundTo: 1000 }, // mirrors and lights are in the whole-house Lighting & mirrors line
    paintFloor: { min: 8000, minSqft: 1000, step: 1000, perSqft: 100, plateau: 16000, plateauEnd: 2000 },
    hardwoodPer1000: 2000,
    roof: { standard: [10000, 10000], complex: [15000, 20000] },
    hvac: { both: [7000, 9000], furnace: [4000, 5000], ac: [4000, 6000], boiler: [20000, 20000] },
    panel: 5000, rewire: 15000, lateral: 10000, stack: [8000, 10000], waterHeater: 2500,
    foundation: [2000, 20000], lead: 5000, leadBeforeYear: 1971,
  };
  function rates(over) {
    const r = JSON.parse(JSON.stringify(DEFAULT_RATES));
    if (over && typeof over === 'object') for (const k of Object.keys(over)) if (k in r) r[k] = over[k];
    return r;
  }

  // Whole-house paint and flooring each (single-family): $8K up to 1,000 sq ft, +$1K per 100 sq ft
  // (partial 100s round up), held at $16K from 1,800 through 2,000 sq ft, then +$1K per 100 sq ft.
  function paintFloor(sqft, R) {
    const p = (R || DEFAULT_RATES).paintFloor, s = Math.max(0, num(sqft));
    if (s <= p.minSqft) return p.min;
    if (s <= p.plateauEnd) return Math.min(p.plateau, p.min + Math.ceil((s - p.minSqft) / p.perSqft) * p.step);
    return p.plateau + Math.ceil((s - p.plateauEnd) / p.perSqft) * p.step;
  }

  const GRADE = { C: 'Contractor-grade', M: 'Design-grade', H: 'Higher-end' };
  const GROUPS = ['Exterior', 'Interior', 'Mechanical', 'Basement'];
  const range = g => Array.isArray(g) ? g : [g, g];
  const smallArea = 'Price this area by its size; the whole-house minimum does not apply';

  // calc(opts, house, R) -> { amount, guide:[lo,hi]|null, scope, flag?, note? }
  const KINDS = {
    paint: { name: 'Painting', group: 'Interior', calc(o, h, R) {
      if (h.multi && !num(o.sqft)) return { amount: 0, scope: 'painting', flag: smallArea + ' (6958: $6K a unit, $2K a stairwell, $4K basement)' };
      const s = num(o.sqft) || h.sqft; return { amount: paintFloor(s, R), scope: 'painting', note: s.toLocaleString() + ' sq ft', flag: h.multi ? 'Whole-house formula used; type an amount for a small unit' : '' };
    } },
    floor: { name: 'Flooring', group: 'Interior', calc(o, h, R) {
      if (h.multi && !num(o.sqft)) return { amount: 0, scope: o.hardwood ? 'hardwood flooring' : 'flooring', flag: smallArea };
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
      return { amount: guide[1], guide, scope: what, single: true };
    } },
    halfBath: { name: 'Half bathroom', group: 'Interior', calc(o, h, R) {
      const g = GRADE[o.grade] ? o.grade : 'C', guide = (R.halfBath || DEFAULT_RATES.halfBath)[g];
      const what = { C: 'half bathroom renovation, contractor-grade finishes', M: 'half bathroom renovation, design-grade finishes', H: 'half bathroom renovation, higher-end finishes' }[g];
      return { amount: guide[1], guide, scope: what, single: true };
    } },
    lighting: { name: 'Lighting & mirrors', group: 'Interior', calc(o, h, R) {
      const g = GRADE[o.grade] ? o.grade : 'C';
      return { amount: num((R.lighting || DEFAULT_RATES.lighting)[g]), scope: 'new light fixtures and mirrors' };
    } },
    bathPart: { name: 'Bathroom updates', group: 'Interior', calc(o, h, R) {
      const p = R.bathPart; let a = 0; const bits = [];
      if (o.toilet) { a += p.toilet; bits.push('toilet'); }
      if (o.vanity === 'C' || o.vanity === 'M') { a += o.vanity === 'M' ? p.vanityM : p.vanityC; bits.push('vanity'); }
      if (o.floor) { a += p.floor; bits.push('flooring'); }
      if (o.surround === 'std' || o.surround === 'ceiling') { a += o.surround === 'ceiling' ? p.surroundCeiling : p.surround; bits.push(o.surround === 'ceiling' ? 'new tile surround to the ceiling' : 'new tile surround'); }
      if (o.mirror) { a += num(p.mirror); bits.push('mirror'); }
      if (o.light) { a += num(p.light); bits.push('light fixture'); }
      return { amount: ceilTo(a, p.roundTo), scope: 'bathroom updates' + (bits.length ? ' (' + andList(bits) + ')' : ''), flag: a ? '' : 'Pick what is being replaced' };
    } },
    roof: { name: 'Roof', group: 'Exterior', calc(o, h, R) { const t = o.type === 'complex' ? 'complex' : 'standard'; const guide = range(R.roof[t]); return { amount: guide[1], guide: guide[0] === guide[1] ? null : guide, scope: t === 'complex' ? 'roof replacement (flat or multilevel)' : 'roof replacement' }; } },
    hvac: { name: 'Furnace / A/C', group: 'Mechanical', calc(o, h, R) {
      const w = R.hvac[o.what] ? o.what : 'both', guide = range(R.hvac[w]);
      const scope = { both: 'furnace and A/C replacement', furnace: 'furnace replacement', ac: 'A/C unit replacement', boiler: 'boiler conversion to forced air with ductwork' }[w];
      return { amount: guide[1], guide: guide[0] === guide[1] ? null : guide, scope, flag: w === 'boiler' ? 'Boiler conversion is $20K and up; more stories cost more' : '' };
    } },
    waterHeater: { name: 'Water heater', group: 'Mechanical', calc(o, h, R) { return { amount: R.waterHeater, scope: 'water heater replacement', note: 'Jason trims it for several at once (Chippewa $2,400 each)' }; } },
    panel: { name: 'Electrical panel', group: 'Mechanical', calc(o, h, R) { return { amount: R.panel, scope: 'electrical panel replacement' }; } },
    rewire: { name: 'Whole-house rewire', group: 'Mechanical', calc(o, h, R) { return { amount: R.rewire, scope: 'whole-house rewire' }; } },
    stack: { name: 'Plumbing stack', group: 'Mechanical', calc(o, h, R) { const g = range(R.stack); return { amount: g[1], guide: g[0] === g[1] ? null : g, scope: 'plumbing stack replacement' }; } },
    lateral: { name: 'Sewer lateral', group: 'Exterior', calc(o, h, R) { return { amount: R.lateral, scope: 'sewer lateral replacement' }; } },
    foundation: { name: 'Foundation', group: 'Exterior', manual: true, calc(o, h, R) { return { amount: 0, guide: R.foundation, scope: 'foundation repair', flag: 'Price it from the photos ($2K to $20K+)' }; } },
    lead: { name: 'Lead-safe allowance', group: 'Interior', calc(o, h, R) { return { amount: R.lead, scope: 'lead-safe work for wall openings', flag: 'Jason\'s pre-' + R.leadBeforeYear + ' rule, not a legal cutoff' }; } },
    cleanout: { name: 'Major cleanout', group: 'Interior', manual: true, calc() { return { amount: 0, scope: 'major cleanout', flag: 'Enter the cleanout $' }; } },
    drywall: { name: 'Drywall', group: 'Interior', manual: true, calc() { return { amount: 0, scope: 'drywall repair', flag: 'Enter the drywall $ from what you see' }; } },
    unitAllow: { name: 'Unit allowance', group: 'Unit', manual: true, calc() { return { amount: 0, scope: '', flag: 'Type the low and high from what the owner says about this unit' }; } },
    custom: { name: 'Custom line', group: 'Interior', manual: true, calc() { return { amount: 0, scope: '' }; } },
  };

  function normalizeHouse(h) {
    h = h || {};
    const sqft = Math.min(20000, Math.max(300, Math.round(num(h.sqft)) || 1400));
    const year = Math.round(num(h.year));
    // EXTRA_LIVING_V1: sqft is the TOTAL; extraSqft is the part of it that is below ground (finished basement).
    const extraSqft = Math.min(sqft, Math.max(0, Math.round(num(h.extraSqft)) || 0));
    return { sqft, extraSqft, stories: Math.min(4, Math.max(1, Math.round(num(h.stories)) || 1)), year: year >= 1700 && year <= 2100 ? year : null, multi: h.type === 'multi' };
  }

  // One line: the calc gives a suggestion; Jason's typed amounts win. A line can carry a range:
  // a typed "to" amount, or the item's own guide (stack $8K-$10K, furnace + A/C $7K-$9K).
  function lineValue(line, house, R) {
    const k = KINDS[line.kind] || KINDS.custom;
    const c = k.calc(line.opts || {}, house, R);
    const typed = blank(line.amount) ? null : num(line.amount);
    const typedHigh = blank(line.amountHigh) ? null : num(line.amountHigh);
    const times = Math.max(1, Math.round(num(line.times)) || 1);
    let lo, hi;
    if (typed != null) { lo = typed; hi = typedHigh != null && typedHigh >= typed ? typedHigh : typed; }
    else if (c.guide && !c.single && !k.manual && c.guide[1] >= c.guide[0]) { lo = c.guide[0]; hi = c.guide[1]; }
    else { lo = c.amount; hi = c.amount; if (typedHigh != null && typedHigh >= lo) hi = typedHigh; }
    const typedScope = String(line.scope || '').trim();
    const scopeBase = typedScope || c.scope || String(line.label || '').trim().toLowerCase();
    return { suggested: c.amount, guide: c.guide || null, each: hi, eachLow: lo, times,
      total: hi * times, low: lo * times, high: hi * times, ranged: hi > lo,
      overridden: typed != null && (typed !== c.amount || typedHigh != null),
      scope: scopeBase + (times > 1 && !typedScope ? ' (' + times + ')' : ''), note: c.note || '', flag: c.flag || '' };
  }

  // Section roles: 'base' (whole house or building), 'unit' (one apartment), 'optional' (priced apart).
  function sectionMode(sec, house) { return sec.mode === 'flat' || sec.mode === 'items' ? sec.mode : (house.multi ? 'items' : 'flat'); }
  function defaultSpread(low, role, mode, onlyAllowances) {
    if (mode === 'items') return role === 'unit' && !onlyAllowances ? 2000 : 0;
    return role === 'optional' ? 5000 : (low >= 100000 ? 15000 : 10000);
  }
  function sectionValue(sec, house, R) {
    const role = sec.role || (sec.optional ? 'optional' : 'base'), mode = sectionMode(sec, house);
    const lines = (sec.lines || []).map(l => Object.assign({ uid: l.uid, label: l.label, group: l.group || (KINDS[l.kind] || KINDS.custom).group, kind: l.kind }, lineValue(l, house, R)));
    const sumLow = lines.reduce((s, l) => s + l.low, 0), sumHigh = lines.reduce((s, l) => s + l.high, 0);
    const extra = blank(sec.spread) ? null : Math.max(0, num(sec.spread));
    let low, high, roundTo, spread, subtotal;
    if (mode === 'flat') {
      subtotal = sumHigh; // single-family: one conservative number per category
      roundTo = [1000, 5000].includes(num(sec.roundTo)) ? num(sec.roundTo) : 5000;
      low = subtotal > 0 ? ceilTo(subtotal, roundTo) : 0;
      spread = extra == null ? defaultSpread(low, role, mode) : extra;
      high = low ? low + spread : 0;
    } else {
      subtotal = sumLow;
      roundTo = blank(sec.roundTo) ? 1000 : ([0, 500, 1000].includes(num(sec.roundTo)) ? num(sec.roundTo) : 1000);
      const onlyAllow = lines.length > 0 && lines.every(l => l.kind === 'unitAllow'); // the owner's range already is the allowance
      spread = extra == null ? defaultSpread(0, role, mode, onlyAllow) : extra;
      low = sumLow > 0 ? (roundTo ? ceilTo(sumLow, roundTo) : sumLow) : 0;
      high = sumHigh > 0 ? (roundTo ? ceilTo(sumHigh + spread, roundTo) : sumHigh + spread) : 0;
      if (high < low) high = low;
    }
    const groups = [];
    for (const l of lines) { let g = groups.find(x => x.name === l.group); if (!g) groups.push(g = { name: l.group, lines: [] }); g.lines.push(l); }
    groups.sort((a, b) => (b.name === 'Exterior') - (a.name === 'Exterior')); // Exterior reads first, like Jason's sheets
    for (const g of groups) {
      const auto = sentence(g.lines.filter(l => l.high > 0 || l.scope).map(l => l.scope));
      const over = sec.groupText && typeof sec.groupText[g.name] === 'string' && sec.groupText[g.name].trim();
      g.auto = auto; g.text = over || auto; g.edited = !!over;
    }
    const autoAll = sentence(lines.filter(l => l.high > 0 || l.scope).map(l => l.scope));
    const overAll = sec.groupText && typeof sec.groupText.__all === 'string' && sec.groupText.__all.trim();
    const flags = lines.filter(l => l.high === 0 || (l.flag && !((KINDS[l.kind] || {}).manual && l.high > 0))).map(l => (l.label || 'Line') + ': ' + (l.flag || 'no amount yet'));
    return { uid: sec.uid, name: sec.name, role, optional: role === 'optional', mode, lines, groups, subtotal, sumLow, sumHigh, roundTo, low, spread, high, flags,
      allText: overAll || autoAll, allAuto: autoAll, allEdited: !!overAll };
  }

  function sentence(parts) {
    const p = parts.map(s => String(s).trim()).filter(Boolean);
    if (!p.length) return '';
    const list = p.length === 1 ? p[0] : p.slice(0, -1).join(', ') + (p.length > 2 ? ',' : '') + ' and ' + p[p.length - 1];
    return list.charAt(0).toUpperCase() + list.slice(1) + '.';
  }

  function hipshot(state, rateOver) {
    const R = rates(rateOver), house = normalizeHouse(state.house);
    const sections = (state.sections || []).map(s => sectionValue(s, house, R));
    const counted = sections.filter(s => s.role !== 'optional' && s.low);
    const low = counted.reduce((a, s) => a + s.low, 0), high = counted.reduce((a, s) => a + s.high, 0);
    // Multifamily cumulative summary: building and other base sections + first unit, then add each unit.
    let summary = null;
    const units = sections.filter(s => s.role === 'unit' && s.low), base = sections.filter(s => s.role === 'base' && s.low);
    if (units.length) {
      let lo = base.reduce((a, s) => a + s.low, 0), hi = base.reduce((a, s) => a + s.high, 0);
      const words = ['One unit', 'Two units', 'Three units', 'Four units', 'Five units', 'Six units', 'Seven units', 'Eight units'];
      summary = units.map((u, i) => { lo += u.low; hi += u.high; return { label: (words[i] || (i + 1) + ' units') + (i === 0 ? ' (' + (u.name || 'first') + ') + building' : ' (add ' + (u.name || 'unit') + ')'), low: lo, high: hi }; });
    }
    const leadHint = house.year && house.year < R.leadBeforeYear && !(state.sections || []).some(s => (s.lines || []).some(l => l.kind === 'lead'));
    return { house, sections, low, high, summary, leadHint };
  }

  function customerText(r, title) {
    const out = [title || 'Preliminary renovation budget', ''];
    let n = 0;
    const units = r.sections.filter(s => s.role === 'unit' && s.low);
    const sec = s => {
      out.push(String(++n).padStart(2, '0') + ' ' + (s.name || (s.optional ? 'Optional work' : 'Base renovation')));
      s.groups.filter(g => g.text).forEach(g => out.push(g.name + ': ' + g.text));
      out.push('Section total: ' + span(s.low, s.high), '');
    };
    const bases = r.sections.filter(s => s.role === 'base' && s.low);
    if (bases.length) sec(bases[0]);
    if (units.length) {
      out.push(String(++n).padStart(2, '0') + ' Individual unit renovation budgets');
      units.forEach(u => out.push((u.name || 'Unit') + ': ' + u.allText + ' ' + span(u.low, u.high)));
      out.push('');
    }
    bases.slice(1).forEach(sec);
    r.sections.filter(s => s.role === 'optional' && s.low).forEach(sec);
    if (r.summary) {
      out.push(String(++n).padStart(2, '0') + ' Budget summary - cumulative project costs');
      r.summary.forEach(x => out.push(x.label + ': ' + span(x.low, x.high)));
      out.push('');
    }
    out.push('We recommend using the high end of this range when evaluating your purchase. This is a preliminary estimate subject to an on-site evaluation, confirmed scope and final selections. JTXD Contracting.');
    return out.join('\n');
  }

  return { DEFAULT_RATES, rates, paintFloor, KINDS, GROUPS, GRADE, normalizeHouse, lineValue, sectionValue, sectionMode, defaultSpread, sentence, hipshot, customerText, money, span, ceilTo };
});
