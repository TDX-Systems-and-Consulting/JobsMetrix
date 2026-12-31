/* JOB_RATES_V1 (Travis 12/30/26): the job type sets the labor rate.
   Residential Remodel = $125 per labor hour; Investor Flip, Investor Rental and Repair/Service = $100.
   The crew is paid $60 an hour either way. New jobs: 18% markup on materials and subs, 15% on labor (Travis 12/31/26; was 17%).
   A new JTXD job carries its own numbers (laborRate, matMarkup, labMarkup), so later changes never
   move an existing estimate. A job without them (made before this) keeps the old $100, 20% and 17%.
   Prices in the catalog are written for $100 an hour. Opening a job switches every price list to that
   job's rates, so what the screens preview and what gets saved always match. */
(function (root) {
  'use strict';
  const BASE = 100, CREW_PAY = 60, OLD = { mat: 20, lab: 17 };
  const TYPES = { 'Residential Remodel': 125, 'Investor Flip': 100, 'Investor Rental': 100, 'Repair/Service': 100 };
  const num = v => Number(v) || 0, r3 = v => Math.round(v * 1000) / 1000;

  // The numbers a job was stamped with, or null for a job made before job rates.
  function jobRates(job) {
    const labor = num(job && job.laborRate); if (!(labor > 0)) return null;
    const pick = (v, d) => (v === undefined || v === null || v === '' || !isFinite(v)) ? d : Number(v);
    return { labor, mat: pick(job.matMarkup, 18), lab: pick(job.labMarkup, 17) };
  }
  const jrFactor = job => { const r = jobRates(job); return r ? r.labor / BASE : 1; };
  // What a new job is stamped with. profile = the company settings (default markups).
  function jrStamp(type, profile) {
    // Until the new markups are saved in Settings (jobRatesV1), a saved 20% is the old standard, not a choice.
    const p = profile && profile.jobRatesV1 ? profile : {}, m = (v, d) => (v === undefined || v === null || v === '' || !isFinite(v)) ? d : Number(v);
    return { laborRate: TYPES[type] || BASE, matMarkup: m(p.defaultMaterialsMarkup, 18), labMarkup: m(p.defaultLaborMarkup, 15) };
  }
  // A lead's customer type, as a job type.
  function jrTypeFromLead(l) {
    const t = String((l && l.type) || '').toLowerCase();
    if (/rental|landlord/.test(t)) return 'Investor Rental';
    if (/flip|investor/.test(t)) return 'Investor Flip';
    if (!t && l && (l.hipshot || num(l.hipHigh) > 0 || /investor/i.test(l.source || ''))) return 'Investor Flip';
    return 'Residential Remodel';
  }
  const jrMarkup = (job, costType) => { const r = jobRates(job) || OLD; return (costType === 'Materials' || costType === 'Subcontractor') ? r.mat : r.lab; };
  // One line priced at $100/hr, turned into this job's price. Other cost types are left alone.
  function jrLine(line, job) {
    if (!jobRates(job) || !['Labor', 'Materials', 'Subcontractor'].includes(line.costType)) return line;
    const c = r3(num(line.unitCost) * (line.costType === 'Labor' ? jrFactor(job) : 1)); if (!c) return line;
    const m = jrMarkup(job, line.costType);
    return { ...line, unitCost: c, markup: m, unitPrice: r3(c * (1 + m / 100)) };
  }

  // Price lists. Each entry's own price is remembered, so switching jobs always starts from it.
  const base = new WeakMap(); let on = 'base';
  function jrEntry(o, kind, job, ck, pk) {
    if (!o || typeof o !== 'object') return;
    ck = ck || 'unitCost'; pk = pk || 'unitPrice';
    let b = base.get(o);
    if (!b || o[ck] !== b.sc || o[pk] !== b.sp) b = { c: o[ck], p: o[pk] }; // new, or its catalog price was edited
    const r = jobRates(job);
    let c = b.c, p = b.p;
    if (r && num(b.c) > 0) {
      c = kind === 'Labor' ? r3(num(b.c) * r.labor / BASE) : b.c;
      p = r3(num(c) * (1 + (kind === 'Labor' ? r.lab : r.mat) / 100));
    }
    o[ck] = c; o[pk] = p; b.sc = c; b.sp = p; base.set(o, b);
  }
  function jrBook(job, lists, force) {
    const r = jobRates(job), key = r ? [r.labor, r.mat, r.lab].join('|') : 'base';
    if (key === on && !force) return; on = key;
    Object.values(lists.catalog || {}).forEach(a => (a || []).forEach(e => { jrEntry(e.materials, 'Materials', job); jrEntry(e.labor, 'Labor', job); }));
    Object.values(lists.bundles || {}).forEach(a => (a || []).forEach(b => Object.values(b.tiers || {}).forEach(t => (t.lines || []).forEach(l => jrEntry(l, l.type === 'labor' ? 'Labor' : 'Materials', job)))));
    Object.values(lists.linear || {}).forEach(i => { jrEntry(i.material, 'Materials', job); jrEntry(i.labor, 'Labor', job); });
    Object.values(lists.paintProduct || {}).forEach(x => jrEntry(x, 'Materials', job, 'cost', 'price'));
    Object.values(lists.paintLabor || {}).forEach(x => jrEntry(x, 'Labor', job, 'cost', 'price'));
    (lists.paintKit || []).forEach(x => jrEntry(x, 'Materials', job));
  }

  // Guided questions name their labor in the wording ("Labor x 30 LF", "Carpet removal x 2 hr").
  const isLab = item => /labor/i.test(item) && !/materials\s*\+\s*labor/i.test(item);
  const jrGuidedCost = (item, cost, job) => (isLab(item) || /\bx\s?[\d.]+\s*hrs?\b/i.test(item)) ? r3(num(cost) * jrFactor(job)) : cost;

  // CO_DAYS_V1: labor hours on a change order. More than 5 adds a day; after that, another day for each
  // full day of a 3-man crew (24 labor hours) with the same 5-hour cutoff.
  function coLaborHours(lines, job) {
    const r = jobRates(job), rate = r ? r.labor : BASE, lab = 1 + (r ? r.lab : OLD.lab) / 100;
    const h = (lines || []).reduce((s, l) => {
      if (l.costType !== 'Labor') return s;
      const q = l.qty === undefined || l.qty === '' ? 1 : num(l.qty);
      if (num(l.unitCost)) return s + q * num(l.unitCost) / rate;
      if (num(l.unitPrice)) return s + q * num(l.unitPrice) / lab / rate;
      return s + (/^(hr|hour)s?$/i.test(l.unit || '') ? q : 0);
    }, 0);
    return Math.round(h * 100) / 100;
  }
  const coDaysFor = hours => { const h = num(hours); return h > 0 ? Math.floor(h / 24) + (h % 24 > 5 ? 1 : 0) : 0; };

  const api = { JOB_TYPES: TYPES, JR_OLD: OLD, JR_CREW_PAY: CREW_PAY, jobRates, jrFactor, jrStamp, jrTypeFromLead, jrMarkup, jrLine, jrBook, jrGuidedCost, coLaborHours, coDaysFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  Object.assign(root, api);
})(typeof window !== 'undefined' ? window : globalThis);
