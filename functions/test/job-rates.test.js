const test = require('node:test'), assert = require('node:assert');
const J = require('../../jobrates.js');
const res = J.jrStamp('Residential Remodel', { defaultMaterialsMarkup: 18, defaultLaborMarkup: 17 }), inv = J.jrStamp('Investor Flip', {});
test('job type sets the labor rate; new jobs carry 18% and 17%', () => {
  assert.deepEqual(res, { laborRate: 125, matMarkup: 18, labMarkup: 17 }); assert.deepEqual(inv, { laborRate: 100, matMarkup: 18, labMarkup: 17 });
  assert.equal(J.jrStamp('Investor Rental').laborRate, 100); assert.equal(J.jrStamp('Repair/Service').laborRate, 100);
});
test('the saved markups are used once they are the new ones', () => {
  assert.equal(J.jrStamp('Investor Flip', { defaultMaterialsMarkup: 20 }).matMarkup, 18); assert.equal(J.jrStamp('Investor Flip', { defaultMaterialsMarkup: 22, jobRatesV1: true }).matMarkup, 22);
});
test('a job made before job rates keeps 20% / 17% and its lines are left alone', () => {
  assert.equal(J.jrMarkup({}, 'Materials'), 20); assert.equal(J.jrMarkup({}, 'Labor'), 17);
  const l = { costType: 'Labor', unitCost: 100, markup: 17, unitPrice: 117 }; assert.equal(J.jrLine(l, {}), l);
});
test('one labor hour is $146.25 retail and $117 investor', () => {
  assert.equal(J.jrLine({ costType: 'Labor', unitCost: 100 }, res).unitPrice, 146.25); assert.equal(J.jrLine({ costType: 'Labor', unitCost: 100 }, inv).unitPrice, 117);
  assert.equal(J.jrLine({ costType: 'Materials', unitCost: 100 }, res).unitPrice, 118); assert.equal(J.jrLine({ costType: 'Permits & Fees', unitCost: 100, unitPrice: 100 }, res).unitPrice, 100);
});
test('switching jobs never compounds, and picks up an edited catalog price', () => {
  const e = { materials: { unitCost: 10, unitPrice: 12 }, labor: { unitCost: 100, unitPrice: 117 } }, L = { catalog: { a: [e] } };
  for (let i = 0; i < 5; i++) { J.jrBook(res, L, true); J.jrBook(inv, L, true); } J.jrBook(res, L, true);
  assert.deepEqual(e, { materials: { unitCost: 10, unitPrice: 11.8 }, labor: { unitCost: 125, unitPrice: 146.25 } });
  e.labor.unitCost = 200; e.labor.unitPrice = 234; J.jrBook(res, L, true); assert.equal(e.labor.unitCost, 250);
  J.jrBook(null, L, true); assert.deepEqual(e, { materials: { unitCost: 10, unitPrice: 12 }, labor: { unitCost: 200, unitPrice: 234 } });
});
test('leads become the right job type', () => {
  assert.equal(J.jrTypeFromLead({ type: 'Investor flip' }), 'Investor Flip'); assert.equal(J.jrTypeFromLead({ type: 'Rental / landlord' }), 'Investor Rental');
  assert.equal(J.jrTypeFromLead({ type: 'Retail homeowner', hipHigh: 5 }), 'Residential Remodel'); assert.equal(J.jrTypeFromLead({ hipHigh: 5 }), 'Investor Flip'); assert.equal(J.jrTypeFromLead({}), 'Residential Remodel');
});
test('more than 5 labor hours adds a day', () => {
  const h = (q, job) => J.coDaysFor(J.coLaborHours([{ costType: 'Labor', qty: q, unitCost: job.laborRate || 100 }, { costType: 'Materials', qty: 99, unitCost: 100 }], job));
  assert.deepEqual([0, 5, 5.5, 24, 29, 30, 60].map(q => h(q, {})), [0, 0, 1, 1, 1, 2, 3]); assert.equal(h(5, res), 0); assert.equal(h(6, res), 1);
  assert.equal(J.coLaborHours([{ costType: 'Labor', unit: 'hr', qty: 6 }], {}), 6);
});
