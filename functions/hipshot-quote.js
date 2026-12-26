/* HIPSHOT_INVESTOR_V1 — turns an investor's plain answers into Jason's Hipshot scope and range.
 * Runs only on the server (hipshotQuote), so investors never see the category prices.
 * Rule of thumb from Jason: when an investor is not sure, the work is INCLUDED (protects them
 * from underbudgeting); hidden-condition worries widen the range instead of inventing prices.
 * PROVISIONAL rates (not in Jason's package, flagged for his review): windows, lighting,
 * landscaping, laminate counters, small-unit paint/flooring, unit allowances. */
'use strict';
const J = require('./hipshot-jason.js');

const PROVISIONAL = {
  windowEach: 500,          // Bon Oak: 9 windows — Jason to confirm
  lightingHouse: 1500,      // single-family lighting refresh — Jason to confirm
  lightingUnit: 2000,       // Chippewa notes: $2,000 a unit
  landscaping: 2500,        // overgrown yard cleanup — Jason to confirm
  laminate: 1000,           // laminate counters by stock lengths — rate OPEN
  stairwellPaint: 2000, stairwellDrywall: 1000, basementPaint: 4000, // Chippewa notes
  unitPaintPerSqft: 10,     // Chippewa: about $6,000 for a ~600 sq ft unit — Jason to confirm
  unit: { turnover: [6000, 8000], partial: [19200, 24200], full: [29000, 35000], renovated: [0, 0] }, // 6954/6958
};

const n = (v, lo, hi, d) => { if (/-/.test(String(v))) return d; const x = Math.round(Number(String(v == null ? '' : v).replace(/[^0-9.]/g, ''))); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
const pick = (v, list, d) => list.includes(v) ? v : d;
const c = (label, amount, group, scope, high) => ({ kind: 'custom', label, amount, amountHigh: high || '', group, scope });

function clean(a) {
  a = a || {};
  return {
    type: pick(a.type, ['single', 'multi'], 'single'),
    units: n(a.units, 2, 8, 2),
    sqft: n(a.sqft, 400, 10000, 1400), year: n(a.year, 1800, 2030, 0), stories: n(a.stories, 1, 4, 1),
    goal: pick(a.goal, ['flip', 'rental'], 'flip'), finish: pick(a.finish, ['C', 'M', 'H'], 'C'),
    roof: pick(a.roof, ['good', 'replace', 'complex', 'unsure'], 'unsure'),
    hvac: pick(a.hvac, ['new', 'mid', 'old', 'acmissing', 'boiler', 'unsure'], 'unsure'),
    waterHeater: pick(a.waterHeater, ['new', 'old', 'unsure'], 'unsure'),
    panel: pick(a.panel, ['modern', 'old', 'unsure'], 'unsure'),
    knob: pick(a.knob, ['no', 'yes', 'unsure'], 'unsure'),
    stack: pick(a.stack, ['good', 'bad', 'unsure'], 'unsure'),
    lateral: pick(a.lateral, ['good', 'bad', 'unknown'], 'unknown'),
    foundation: pick(a.foundation, ['none', 'minor', 'major'], 'none'),
    kitchen: pick(a.kitchen, ['keep', 'refresh', 'full'], 'full'), cabinets: n(a.cabinets, 4, 40, 12), appliances: a.appliances !== false,
    fullBathReno: n(a.fullBathReno, 0, 8, 0), bathUpdate: n(a.bathUpdate, 0, 8, 0),
    paint: a.paint !== false, flooring: a.flooring !== false, hardwood: !!a.hardwood,
    windows: n(a.windows, 0, 60, 0), lighting: !!a.lighting, landscaping: !!a.landscaping,
    drywall: pick(a.drywall, ['minor', 'major'], 'minor'), smells: !!a.smells, trashed: !!a.trashed,
    unitConditions: Array.isArray(a.unitConditions) ? a.unitConditions.slice(0, 8).map(x => pick(x, ['renovated', 'turnover', 'partial', 'full', 'unsure'], 'unsure')) : [],
    stairwells: n(a.stairwells, 0, 4, 0), basementPaint: !!a.basementPaint,
  };
}

// Returns the Hipshot state (same shape the team tool saves), plus why-notes and review flags.
function buildState(raw) {
  const a = clean(raw), multi = a.type === 'multi';
  const lines = [], why = [], review = [];
  const add = (l, note) => { lines.push(Object.assign({ times: 1, opts: {} }, l)); if (note) why.push(note); };
  // ── Systems: "not sure" is included.
  if (a.roof === 'replace') add({ kind: 'roof', opts: { type: 'standard' } });
  if (a.roof === 'complex') add({ kind: 'roof', opts: { type: 'complex' } });
  if (a.roof === 'unsure') add({ kind: 'roof', opts: { type: 'standard' } }, 'a roof replacement, because the roof condition is unknown');
  const sys = multi ? Math.max(1, a.units) : 1;
  if (a.hvac === 'old') add({ kind: 'hvac', opts: { what: 'both' }, times: sys });
  if (a.hvac === 'unsure') add({ kind: 'hvac', opts: { what: 'both' }, times: sys }, 'furnace and A/C replacement, because their age is unknown');
  if (a.hvac === 'acmissing') add({ kind: 'hvac', opts: { what: 'ac' }, times: sys });
  if (a.hvac === 'boiler') { add({ kind: 'hvac', opts: { what: 'boiler' } }); review.push('Boiler conversion: price depends on stories and layout'); }
  if (a.waterHeater !== 'new') add({ kind: 'waterHeater', times: sys, amount: sys > 1 ? 2400 : '' }, a.waterHeater === 'unsure' ? 'water heater replacement, because its age is unknown' : '');
  if (a.knob === 'yes') add({ kind: 'rewire', times: multi ? sys : 1 });
  else {
    if (a.panel === 'old' || a.panel === 'unsure') add({ kind: 'panel', times: sys }, a.panel === 'unsure' ? 'an electrical panel upgrade, because the panel was not shown' : '');
    if (a.knob === 'unsure') review.push('Wiring: old cloth or knob-and-tube wiring may not be visible; photos of the panel, the wiring coming out of it and any exposed basement joists help');
  }
  const old = a.year && a.year < 1960;
  if (a.stack === 'bad' || (a.stack === 'unsure' && (old || !a.year))) add({ kind: 'stack' }, a.stack === 'unsure' ? 'a plumbing stack replacement, because older cast-iron stacks often need it' : '');
  if (a.lateral === 'bad') add({ kind: 'lateral' });
  if (a.lateral === 'unknown') review.push('Sewer lateral: not included; get a camera inspection during due diligence');
  if (a.foundation === 'minor') add(c('Foundation', 2000, 'Exterior', 'minor foundation repair', 5000));
  if (a.foundation === 'major') { add(c('Foundation', 10000, 'Exterior', 'foundation repair', 20000)); review.push('Foundation: a professional assessment is recommended'); }
  // ── Exterior
  if (a.windows) add(c('Windows', PROVISIONAL.windowEach * a.windows, 'Exterior', 'replacement of ' + a.windows + ' window' + (a.windows > 1 ? 's' : '')));
  if (a.landscaping) add(c('Landscaping', PROVISIONAL.landscaping, 'Exterior', 'landscaping'));
  // ── Interior
  const sections = [];
  if (!multi) {
    if (a.paint) add({ kind: 'paint' });
    if (a.flooring) add({ kind: 'floor', opts: { hardwood: a.hardwood } });
    if (a.kitchen === 'full') add({ kind: 'kitchen', opts: { grade: a.finish, cabinets: a.cabinets, counter: a.finish === 'C' ? 'laminate' : 'stone', laminate: PROVISIONAL.laminate, counterSqft: 30, backsplash: a.finish !== 'C', appliances: a.appliances } });
    if (a.kitchen === 'refresh') add({ kind: 'kitchen', opts: { repaint: true, cabinets: a.cabinets, counter: a.finish === 'C' ? 'laminate' : 'stone', laminate: PROVISIONAL.laminate, counterSqft: 30, appliances: a.appliances } });
    if (a.fullBathReno) add({ kind: 'bath', opts: { grade: a.finish }, times: a.fullBathReno });
    if (a.bathUpdate) add({ kind: 'bathPart', opts: { toilet: true, vanity: a.finish === 'C' ? 'C' : 'M', floor: true }, times: a.bathUpdate });
    if (a.lighting) add(c('Lighting', PROVISIONAL.lightingHouse, 'Interior', 'lighting'));
    const opensWalls = a.kitchen === 'full' || a.fullBathReno > 0 || a.drywall === 'major';
    if (a.year && a.year < 1971 && opensWalls) add({ kind: 'lead' }, 'lead-safe work, because the house was built before 1971 and walls will be opened');
    sections.push({ uid: 'base', name: 'Base renovation', role: 'base', lines });
  } else {
    if (a.stairwells) { add(c('Stairwell paint', PROVISIONAL.stairwellPaint * a.stairwells, 'Common stairwells', 'painting')); add(c('Stairwell drywall', PROVISIONAL.stairwellDrywall * a.stairwells, 'Common stairwells', 'drywall work')); }
    if (a.basementPaint) add(c('Basement paint', PROVISIONAL.basementPaint, 'Basement', 'painting'));
    sections.push({ uid: 'bldg', name: 'Exterior, common areas & building systems', role: 'base', roundTo: 1000, lines });
    const per = Math.round(a.sqft / a.units);
    for (let i = 0; i < a.units; i++) {
      let cond = a.unitConditions[i] || 'unsure';
      if (cond === 'unsure') { cond = 'full'; why.push('a full kitchen, bath and flooring allowance for unit ' + (i + 1) + ', because its condition is unknown'); }
      if (cond === 'renovated') continue;
      const r = PROVISIONAL.unit[cond];
      const scope = { turnover: 'painting and minor repairs at turnover', partial: 'partial kitchen and bath updates', full: 'full kitchen, bathroom and flooring renovation allowance' }[cond];
      sections.push({ uid: 'u' + i, name: 'Unit ' + (i + 1), role: 'unit', spread: 2000, roundTo: 1000, lines: [{ kind: 'unitAllow', amount: r[0], amountHigh: r[1], scope, times: 1, opts: {} }], note: per + ' sq ft' });
    }
  }
  // Hidden conditions widen the range (Jason: "I can't see smells").
  let widen = 0;
  if (a.smells) { widen += 5000; review.push('Odors, soft floors or stains: remediation and subfloor work may be needed'); }
  if (a.drywall === 'major') { widen += 5000; review.push('Extensive drywall damage: measured at the walkthrough'); }
  if (a.trashed) { widen += 5000; review.push('Heavy cleanout: priced at the walkthrough'); }
  if (!multi) sections[0].spread = undefined;
  return { state: { house: { type: a.type, sqft: a.sqft, year: a.year || '', stories: a.stories }, sections }, why, review, widen, answers: a };
}

function quote(raw) {
  const b = buildState(raw);
  const r = J.hipshot(b.state);
  let low = r.low, high = r.high;
  if (b.answers.type === 'single' && low) high = low + J.defaultSpread(low, 'base', 'flat') + b.widen; // round up + $10K/$15K (+ hidden-condition widening)
  else if (low) high += b.widen;
  const scope = r.sections.filter(s => s.low).flatMap(s => s.role === 'unit' ? [s.name + ': ' + s.allText] : s.groups.filter(g => g.text).map(g => g.name + ': ' + g.text)).filter(Boolean);
  return { low, high, scope, why: b.why, review: b.review, state: b.state, answers: b.answers, result: r };
}

module.exports = { PROVISIONAL, clean, buildState, quote };
