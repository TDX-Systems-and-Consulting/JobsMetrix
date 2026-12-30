/* HIPSHOT_INVESTOR_V1 — turns an investor's plain answers into Jason's Hipshot scope and range.
 * Runs only on the server (hipshotQuote), so investors never see the category prices.
 * Rule of thumb from Jason: when an investor is not sure, the work is INCLUDED (protects them
 * from underbudgeting); hidden-condition worries widen the range instead of inventing prices.
 * PROVISIONAL rates (not in Jason's package, flagged for his review): windows, lighting,
 * landscaping, laminate counters, small-unit paint/flooring, unit allowances. */
'use strict';
const J = require('./hipshot-jason.js');

const PROVISIONAL = {
  // Confirmed by Jason (Dec 26 answers)
  windowEach: 800,                 // $800 each
  lightingPerSqftFlip: 4,          // midgrade flip: $4,000 per 1,000 sq ft
  lightingRental: 2000,            // small rental: about $2,000
  lightingContractor: 2000,        // contractor grade (basic fixtures, no fans): about $2,000 a house
  yardLight: 1000,                 // basic cleanup about $1,000 and up (Pevely $600, Shonda's $1,600)
  yardHeavy: 2000,                 // heavier cleanup: still priced at the walkthrough
  laminatePer8ft: 500,             // $500 per 8 ft of counter
  doorsPerUnit: 5000,              // replacing doors: $5,000 per unit (house = one unit)
  openWallEach: 5000,              // an 8-10 ft opening: about $5,000; wider needs engineering
  // Still provisional (Jason to confirm)
  stairwellPaintPerFloor: 1000,    // Jason: $1,000 per floor per stairwell (walls, railing, window ledges, trim)
  stairwellDrywall: 1000,          // only when the photos show real damage
  basementPaint: 4000,             // walls and floor, same for single-family and multifamily
  basementCeiling: 2000,           // ceilings add about half
  partialFloorPerSqft: 8,          // some rooms: same $8/sq ft (includes baseboards)
  unitPaintPerSqft: 8,             // Jason: $8/sq ft paint covers drywall repair and wood filling
  unitFloorPerSqft: 8,             // Jason: $8/sq ft flooring includes baseboards
  unitCabinets: 10,
  unit: { turnover: [6000, 8000] }, // Jason: paint everything in the unit (walls, ceilings, trim, doors, windows)
};

// Work Jason has not priced for Hipshot yet: shown to the investor as NOT included.
const NOT_PRICED = { siding: 'Siding', gutters: 'Gutters', concrete: 'Concrete (driveway, walks, steps)', basementFinish: 'Finishing the basement', deck: 'Deck or porch work', fence: 'Fence work', refinish: 'Refinishing hardwood floors', extraRoom: 'Finishing an extra room (office, attic)', other: 'Other work you listed' };

const n = (v, lo, hi, d) => { if (/-/.test(String(v))) return d; const x = Math.round(Number(String(v == null ? '' : v).replace(/[^0-9.]/g, ''))); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
const pick = (v, list, d) => list.includes(v) ? v : d;
const c = (label, amount, group, scope, high) => ({ kind: 'custom', label, amount, amountHigh: high || '', group, scope });

function clean(a) {
  a = a || {};
  return {
    type: pick(a.type, ['single', 'multi'], 'single'),
    units: n(a.units, 2, 8, 2),
    // EXTRA_LIVING_V1 (Travis 12/30/26): sqft is above ground, as typed. The total is worked out in
    // buildState, never stored here, because saved answers are cleaned and priced again later.
    sqft: n(a.sqft, 400, 10000, 1400), extraSqft: n(a.extraSqft, 0, 10000, 0), year: n(a.year, 1800, 2030, 0), stories: n(a.stories, 1, 4, 1),
    goal: pick(a.goal, ['flip', 'rental'], 'flip'), finish: pick(a.finish, ['C', 'M', 'H'], 'C'),
    roof: pick(a.roof, ['good', 'replace', 'complex', 'unsure'], 'unsure'),
    hvac: pick(a.hvac, ['new', 'mid', 'old', 'acmissing', 'boiler', 'unsure'], 'unsure'),          // old = over 20 years
    waterHeater: pick(a.waterHeater, ['new', 'old', 'unsure'], 'unsure'),                           // old = over 10 years
    panel: pick(a.panel, ['modern', 'fuses', 'problem', 'unsure'], 'unsure'),
    knob: pick(a.knob, ['no', 'yes', 'unsure'], 'unsure'),
    stack: pick(a.stack, ['pvc', 'castok', 'castbad', 'unsure'], 'unsure'),
    lateral: pick(a.lateral, ['good', 'bad', 'unknown'], 'unknown'),
    foundation: pick(a.foundation, ['none', 'minor', 'major'], 'none'),
    kitchen: pick(a.kitchen, ['keep', 'refresh', 'full'], 'full'), cabinets: n(a.cabinets, 4, 40, 12), counterFt: n(a.counterFt, 0, 80, 16), appliances: a.appliances !== false,
    fullBathReno: n(a.fullBathReno, 0, 8, 0), bathUpdate: n(a.bathUpdate, 0, 8, 0), halfBathReno: n(a.halfBathReno, 0, 8, 0), halfBathUpdate: n(a.halfBathUpdate, 0, 8, 0),
    paint: a.paint !== false, extPaint: !!a.extPaint,
    floorScope: pick(a.floorScope, ['all', 'some', 'none'], a.flooring === false ? 'none' : 'all'), floorSqft: n(a.floorSqft, 0, 10000, 0),
    flooring: a.flooring !== false, hardwood: !!a.hardwood,
    windows: n(a.windows, 0, 60, 0), lighting: !!a.lighting, doors: !!a.doors, openWalls: n(a.openWalls, 0, 6, 0), bigOpening: !!a.bigOpening,
    yard: pick(a.yard, ['none', 'light', 'heavy'], a.landscaping ? 'light' : 'none'),
    drywall: pick(a.drywall, ['minor', 'major'], 'minor'), smells: !!a.smells, trashed: !!a.trashed,
    unitConditions: Array.isArray(a.unitConditions) ? a.unitConditions.slice(0, 8).map(x => pick(x, ['renovated', 'turnover', 'partial', 'full', 'unsure'], 'unsure')) : [],
    stairwells: n(a.stairwells, 0, 4, 0), stairDamage: !!a.stairDamage,
    notPriced: Array.isArray(a.notPriced) ? a.notPriced.filter(x => NOT_PRICED[x]).slice(0, 10) : [],
    basement: pick(a.basement, ['none', 'paint', 'ceiling'], a.basementPaint === true ? 'paint' : 'none'),
  };
}

const laminate = ft => Math.ceil(Math.max(0, ft) / 8) * PROVISIONAL.laminatePer8ft;
const lighting = (a, sqft) => a.goal === 'rental' ? PROVISIONAL.lightingRental : a.finish === 'C' ? PROVISIONAL.lightingContractor : Math.max(1000, J.ceilTo(PROVISIONAL.lightingPerSqftFlip * sqft, 500));

// A unit that has not been renovated: Jason prices it like a standard flip of that unit,
// without the $10K-$15K hidden-condition markup (the unit gets $2K-$5K instead).
function fullUnitLines(a, sqft) {
  const L = [
    c('Painting', J.ceilTo(PROVISIONAL.unitPaintPerSqft * sqft, 500), 'Unit', 'painting'),
    c('Flooring', J.ceilTo(PROVISIONAL.unitFloorPerSqft * sqft, 500), 'Unit', 'flooring'),
    { kind: 'kitchen', group: 'Unit', opts: { grade: a.finish, cabinets: PROVISIONAL.unitCabinets, counter: a.finish === 'C' ? 'laminate' : 'stone', laminate: laminate(12), counterSqft: 25, backsplash: a.finish !== 'C', appliances: true } },
    { kind: 'bath', group: 'Unit', opts: { grade: a.finish } },
    c('Lighting', lighting(a, sqft), 'Unit', 'lighting'),
  ];
  if (a.doors) L.push(c('Doors', PROVISIONAL.doorsPerUnit, 'Unit', 'new doors'));
  return L;
}

function basementLines(a, add) {
  if (a.basement === 'paint') add(c('Basement paint', PROVISIONAL.basementPaint, 'Basement', 'painting walls and floor'));
  if (a.basement === 'ceiling') add(c('Basement paint', PROVISIONAL.basementPaint + PROVISIONAL.basementCeiling, 'Basement', 'painting walls, floor and ceiling'));
}

// "Some updates": the unit keeps its layout and cabinets. Built from Jason's own categories
// (paint and flooring at $8/sq ft, cabinet repaint + new laminate, bathroom updates, lighting)
// instead of a fixed number. For an 800 sq ft unit this lands near his 6958 unit 1W ($19,200-$24,200).
function partialUnitLines(a, sqft) {
  const L = [
    c('Painting', J.ceilTo(PROVISIONAL.unitPaintPerSqft * sqft, 500), 'Unit', 'painting'),
    c('Flooring', J.ceilTo(PROVISIONAL.unitFloorPerSqft * sqft, 500), 'Unit', 'flooring'),
    { kind: 'kitchen', group: 'Unit', opts: { repaint: true, cabinets: PROVISIONAL.unitCabinets, counter: 'laminate', laminate: laminate(12), appliances: false } },
    { kind: 'bathPart', group: 'Unit', opts: { toilet: true, vanity: a.finish === 'C' ? 'C' : 'M', floor: false } },
    c('Lighting', lighting(a, sqft), 'Unit', 'lighting'),
  ];
  if (a.doors) L.push(c('Doors', PROVISIONAL.doorsPerUnit, 'Unit', 'new doors'));
  return L;
}

// Returns the Hipshot state (same shape the team tool saves), plus why-notes and review flags.
function buildState(raw) {
  const a = clean(raw), multi = a.type === 'multi', totalSqft = a.sqft + a.extraSqft;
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
    if (a.panel === 'fuses' || a.panel === 'problem' || a.panel === 'unsure') add({ kind: 'panel', times: sys }, a.panel === 'unsure' ? 'an electrical panel upgrade, because the panel type is unknown' : '');
    if (a.knob === 'unsure') review.push('Wiring: old cloth or knob-and-tube wiring may not be visible; photos of the panel, the wiring coming out of it and any exposed basement joists help');
  }
  if (a.stack === 'castbad' || a.stack === 'unsure') add({ kind: 'stack' }, a.stack === 'unsure' ? 'a plumbing stack replacement, because the pipe material is unknown' : '');
  if (a.stack === 'castok') review.push('Cast-iron stack: not included because it looks good; we will check it at the walkthrough');
  if (a.lateral === 'bad') add({ kind: 'lateral' });
  if (a.lateral === 'unknown') review.push('Sewer lateral: not included; get a camera inspection during due diligence');
  if (a.foundation === 'minor') add(c('Foundation', 2000, 'Exterior', 'minor foundation repair', 5000));
  if (a.foundation === 'major') { add(c('Foundation', 10000, 'Exterior', 'foundation repair', 20000)); review.push('Foundation: a professional assessment is recommended'); }
  // ── Exterior
  // Exterior paint: same as interior (Jason) — the whole-house paint formula on the house size.
  // Above ground only: a finished basement adds no outside walls to paint.
  if (a.extPaint) add(c('Exterior painting', J.paintFloor(a.sqft), 'Exterior', 'exterior painting'));
  if (a.windows) add(c('Windows', PROVISIONAL.windowEach * a.windows, 'Exterior', 'replacement of ' + a.windows + ' window' + (a.windows > 1 ? 's' : '')));
  if (a.yard === 'light') add(c('Yard cleanup', PROVISIONAL.yardLight, 'Exterior', 'yard cleanup'));
  if (a.yard === 'heavy') { add(c('Yard cleanup', PROVISIONAL.yardHeavy, 'Exterior', 'yard cleanup')); review.push('Heavy yard cleanup: the final amount depends on how much there is'); }
  // ── Interior
  const sections = [];
  const hidden = a.smells || a.trashed || a.drywall === 'major';
  if (a.smells) review.push('Odors, soft floors or stains: remediation and subfloor work may be needed');
  if (a.drywall === 'major') review.push('Extensive drywall damage: measured at the walkthrough');
  if (a.trashed) review.push('Heavy cleanout: priced at the walkthrough');
  if (!multi) {
    if (a.paint) add({ kind: 'paint' });
    if (a.floorScope === 'all') add({ kind: 'floor', opts: { hardwood: a.hardwood } });
    if (a.floorScope === 'some') {
      const sq = a.floorSqft || 300;
      add(c('Flooring', Math.max(1000, J.ceilTo(PROVISIONAL.partialFloorPerSqft * sq, 500)), 'Interior', 'flooring in some rooms'));
      if (!a.floorSqft) review.push('Flooring: priced for about 300 sq ft because the area was not given');
    }
    const counter = a.finish === 'C' ? 'laminate' : 'stone';
    if (a.kitchen === 'full') add({ kind: 'kitchen', opts: { grade: a.finish, cabinets: a.cabinets, counter, laminate: laminate(a.counterFt), counterSqft: Math.max(10, Math.round(a.counterFt * 2)), backsplash: a.finish !== 'C', appliances: a.appliances } });
    if (a.kitchen === 'refresh') add({ kind: 'kitchen', opts: { repaint: true, cabinets: a.cabinets, counter, laminate: laminate(a.counterFt), counterSqft: Math.max(10, Math.round(a.counterFt * 2)), appliances: a.appliances } });
    if (a.fullBathReno) add({ kind: 'bath', opts: { grade: a.finish }, times: a.fullBathReno });
    if (a.bathUpdate) add({ kind: 'bathPart', opts: { toilet: true, vanity: a.finish === 'C' ? 'C' : 'M', floor: true }, times: a.bathUpdate });
    if (a.halfBathReno) add({ kind: 'halfBath', opts: { grade: a.finish }, times: a.halfBathReno });
    if (a.halfBathUpdate) add({ kind: 'bathPart', label: 'Half bath updates', opts: { toilet: true, vanity: a.finish === 'C' ? 'C' : 'M', floor: true }, times: a.halfBathUpdate });
    if (a.lighting) add({ kind: 'lighting', opts: { grade: a.finish } }); // Jason 12/28/26: $5K low/mid, $7.5K high, covers mirrors
    if (a.doors) add(c('Doors', PROVISIONAL.doorsPerUnit, 'Interior', 'new doors'));
    basementLines(a, add);
    if (a.openWalls) add(c('Open walls', PROVISIONAL.openWallEach * a.openWalls, 'Interior', 'opening ' + (a.openWalls > 1 ? a.openWalls + ' walls' : 'a wall') + ' to improve the layout'));
    if (a.bigOpening) review.push('An opening wider than 10 feet needs engineering; it is not in this range and is priced after the walkthrough');
    // Lead-safe allowance only when existing walls get demolished or reframed (Jason).
    if (a.year && a.year < 1971 && (a.openWalls || a.bigOpening)) add({ kind: 'lead' }, 'lead-safe work, because the house was built before 1971 and walls will be opened');
    sections.push({ uid: 'base', name: 'Base renovation', role: 'base', lines, hidden });
  } else {
    if (a.stairwells) {
      add(c('Stairwell paint', PROVISIONAL.stairwellPaintPerFloor * a.stories * a.stairwells, 'Common stairwells', 'painting walls, railings and trim'));
      if (a.stairDamage) add(c('Stairwell drywall', PROVISIONAL.stairwellDrywall * a.stairwells, 'Common stairwells', 'drywall repair'));
    }
    basementLines(a, add);
    // Building-wide unknowns live here, once (Jason), not on every unit.
    sections.push({ uid: 'bldg', name: 'Exterior, common areas & building systems', role: 'base', roundTo: 1000, spread: hidden ? 5000 : 0, lines });
    const per = Math.max(300, Math.round(totalSqft / a.units));
    for (let i = 0; i < a.units; i++) {
      let cond = a.unitConditions[i] || 'unsure';
      if (cond === 'renovated') continue;
      if (cond === 'unsure') why.push('a full renovation of unit ' + (i + 1) + ', because its condition is unknown');
      let ul;
      if (cond === 'full' || cond === 'unsure') ul = fullUnitLines(a, per);
      else if (cond === 'partial') ul = partialUnitLines(a, per);
      else {
        const r = PROVISIONAL.unit.turnover;
        ul = [{ kind: 'unitAllow', amount: r[0], amountHigh: r[1], scope: 'painting walls, ceilings, trim, doors and windows', opts: {} }];
        if (a.doors) ul.push(c('Doors', PROVISIONAL.doorsPerUnit, 'Unit', 'new doors'));
      }
      sections.push({ uid: 'u' + i, name: 'Unit ' + (i + 1), role: 'unit', spread: 2000, roundTo: 1000, lines: ul.map(l => Object.assign({ times: 1, opts: {} }, l)) });
    }
  }
  // Jason 12/28/26: every bathroom remodel (full or half) carries one Lighting & mirrors line per house
  // or unit: $5K contractor/midgrade, $7.5K higher-end. It replaces any other lighting line there.
  sections.forEach(sec => {
    const b = sec.lines.find(l => l.kind === 'bath' || l.kind === 'halfBath'); if (!b) return;
    sec.lines = sec.lines.filter(l => l.kind !== 'lighting' && !(l.kind === 'custom' && l.label === 'Lighting'));
    sec.lines.push({ kind: 'lighting', group: b.group || 'Interior', opts: { grade: a.finish }, times: 1 });
  });
  return { state: { house: { type: a.type, sqft: totalSqft, extraSqft: a.extraSqft, year: a.year || '', stories: a.stories }, sections: sections.map(({ hidden, ...x }) => x) }, why, review, hidden, answers: a };
}

function quote(raw) {
  const b = buildState(raw);
  const notIncluded = b.answers.notPriced.map(k => NOT_PRICED[k]);
  const r = J.hipshot(b.state);
  let low = r.low, high = r.high;
  // to the top of his $10K-$15K hidden-condition allowance (one bump, not one per worry).
  if (b.answers.type === 'single' && low) high = low + J.defaultSpread(low, 'base', 'flat') + (b.hidden ? 5000 : 0);
  const scope = r.sections.filter(s => s.low).flatMap(s => s.role === 'unit' ? [s.name + ': ' + s.allText] : s.groups.filter(g => g.text).map(g => g.name + ': ' + g.text)).filter(Boolean);
  return { low, high, scope, why: b.why, review: b.review, notIncluded, state: b.state, answers: b.answers, result: r };
}

module.exports = { PROVISIONAL, NOT_PRICED, clean, buildState, quote };
