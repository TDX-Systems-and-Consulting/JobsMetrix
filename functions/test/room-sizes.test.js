// Room Sizes (ROOM_SIZES_V1) against the numbers on Jason's own Google Sheet.
'use strict';
const test = require('node:test'), assert = require('node:assert');
const R = require('../../rooms.js');
const SHEET = [[12.5, 20.5, 256.25, 528, 66], [12, 10, 120, 352, 44], [12, 10, 120, 352, 44], [33, 18, 594, 816, 102], [6.5, 10, 65, 264, 33], [5, 8, 40, 208, 26], [11, 12.75, 140.25, 380, 47.5], [4.5, 8, 36, 200, 25], [11, 12, 132, 368, 46], [9, 10, 90, 304, 38]];
test("every room and the totals match Jason's sheet", () => {
  SHEET.forEach(([l, w, floor, wall, trim]) => assert.deepStrictEqual(R.rmCalc({ l, w }), { ok: true, floor, wall, trim, h: 8 }));
  assert.deepStrictEqual(R.rmTotals(SHEET.map(([l, w]) => ({ l, w }))), { floor: 1593.5, wall: 3772, trim: 471.5, count: 10 });
});
test('feet and inches, taller ceilings, blanks and bad entries', () => {
  for (const [v, ft] of [["12'6\"", 12.5], ["12' 6", 12.5], ['12 ft 6 in', 12.5], ['12’', 12], ['150"', 12.5], ["10'6 1/2\"", 10.5417], ['12.5', 12.5], ['', null], ['abc', null], ['0', null], ['-4', null], ['12 6', null]]) assert.strictEqual(R.rmParse(v), ft, v);
  assert.strictEqual(R.rmCalc({ l: 10, w: 10, h: 9 }).wall, 360);
  assert.strictEqual(R.rmCalc({ l: 10, w: '' }).ok, false);
});
test('estimate rooms show up on their own; job-wide groups are left out until someone sizes them', () => {
  const g = [{ id: 'a', name: 'Kitchen' }, { id: 'b', name: 'MEP' }, { id: 'c', name: 'Job Standards', stdGroup: true }, { id: 'd', name: 'House-Wide Supplies', autoHouse: true }];
  const rows = R.rmRows({ g_a: { l: '10', w: '12' }, r_1: { name: 'Hall closet', l: '3', w: '4', order: 1 }, g_gone: { name: '', l: '', w: '' } }, g);
  assert.deepStrictEqual(rows.map(r => [r.name, r.hidden]), [['Kitchen', false], ['MEP', true], ['Hall closet', false]]);
});
test('rows pasted from the sheet, header and total rows skipped', () => {
  const t = 'Location Name:\tLength (ft):\tWidth (ft):\tArea\nGlobal\t\t\t1593.50\nLiving\t12.5\t20.5\t256.25\n\t12\t10\t120';
  assert.deepStrictEqual(R.rmPaste(t), [{ name: 'Living', l: 12.5, w: 20.5 }, { name: '', l: 12, w: 10 }]);
  assert.deepStrictEqual(R.rmPaste('12.5\t20.5\n12\t10').map(r => r.l), [12.5, 12]);
  assert.deepStrictEqual(R.rmPaste('12.5\t20.5\t256.25'), [{ name: '', l: 12.5, w: 20.5 }]);
});
