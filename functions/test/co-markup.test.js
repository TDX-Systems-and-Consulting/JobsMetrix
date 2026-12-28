const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '../../kytrac-app.js'), 'utf8');
const src = app.slice(app.indexOf("const CO_COST_TYPES"), app.indexOf('function coLineInput('));
const edit = new Function('getDefaultMarkupForCostType', src + 'return coLineEdit;')(t => ['Materials', 'Subcontractor'].includes(t) ? 20 : 17);
const line = o => ({ costType: 'Materials', unitCost: 0, unitPrice: 0, ...o });
test('typing a cost fills the price', () => {
  assert.equal(edit(line(), 'unitCost', '5').unitPrice, 6);
  assert.equal(edit(line({ costType: 'Labor' }), 'unitCost', '100').unitPrice, 117);
  const l = line(); for (const v of ['5', '50', '500', '']) edit(l, 'unitCost', v); assert.equal(l.unitPrice, 0);
  assert.equal(edit(l, 'unitCost', '10').unitPrice, 12);
});
test('markup can be changed and sticks when the cost changes', () => {
  const l = edit(line(), 'unitCost', '5'); assert.equal(edit(l, 'markup', '15').unitPrice, 5.75);
  assert.equal(edit(l, 'unitCost', '10').unitPrice, 11.5); assert.equal(edit(l, 'markup', '').unitPrice, 10);
});
test('changing the type uses that type\'s markup', () => assert.equal(edit(edit(line(), 'unitCost', '100'), 'costType', 'Labor').unitPrice, 117));
test('a hand-typed price shows its markup; one typed with no cost is never moved', () => {
  const l = edit(line(), 'unitCost', '100'); edit(l, 'unitPrice', '130'); assert.equal(l.markup, 30);
  const f = edit(line(), 'unitPrice', '400'); edit(f, 'unitCost', '3'); edit(f, 'unitCost', '320'); assert.deepEqual([f.unitPrice, f.markup], [400, 25]);
});
test('an agreed price does not move; older lines keep their own markup', () => {
  assert.equal(edit(line({ unitCost: 100, unitPrice: 115, _keep: true }), 'unitCost', '110').unitPrice, 115);
  assert.equal(edit(line({ unitCost: 5, unitPrice: 5.75 }), 'unitCost', '6').unitPrice, 6.9);
});
