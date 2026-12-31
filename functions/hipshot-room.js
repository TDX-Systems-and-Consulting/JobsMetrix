// HIPSHOT_ROOM_V1: Room by room Hipshot pricing, server side only.
// Same numbers as the JobsMetrix guided kitchen and bath questions
// (KQ_PRICE / BQ_PRICE in kytrac-app.js), marked up 20% materials / 17% labor.
// Customers only ever get the range and the package list back, never costs.
'use strict';

const MU = { mat: 1.20, lab: 1.17 };
const FINISHES = ['Contractor', 'Design', 'High-end'];
const G = { Contractor: 'Contractor Grade', Design: 'Design Grade', 'High-end': 'Premium' };
const LVPG = { Contractor: 'Contractor Grade (12 mil)', Design: 'Design Grade (20 mil)', 'High-end': 'Premium (24+ mil)' };
const LIVE_ROOMS = ['Kitchen', 'Full bath'];

const KP = {
  cab: { 'Contractor Grade': 400, 'Design Grade': 550, 'Premium': 1000 },
  ctr: { 'Contractor Grade': 59, 'Design Grade': 97, 'Premium': 189 },
  sink: { 'Single bowl': 101, 'Double bowl': 147.72, lab: 300 },
  fau: { 'Contractor Grade': 109, 'Design Grade': 219, 'Premium': 349 },
  bs: { 'Contractor Grade': 6, 'Design Grade': 8, 'Premium': 10 },
  pend: { 'Contractor Grade': 40, 'Design Grade': 75, 'Premium': 175 },
  app: { 'Black or white': [400, 600, 550, 180], White: [400, 600, 550, 180], Stainless: [500, 759, 700, 229], 'High-end stainless': [700, 1100, 1000, 400] },
};
const BP = {
  dry: { std: 0.54, mr: 0.71, sup: 0.07 },
  tile: { 'Contractor Grade': 6, 'Design Grade': 8, 'Premium': 10 },
  tub: { 'New walk-in shower': { 'Contractor Grade': 249, 'Design Grade': 299, 'Premium': 349 }, 'New tub and shower combo': { 'Contractor Grade': 729, 'Design Grade': 899, 'Premium': 1099 } },
  sur: { 'Contractor Grade': 289.99, 'Design Grade': 399, 'Premium': 699 },
  door: { 'Contractor Grade': 349, 'Design Grade': 549, 'Premium': 699 },
  lvp: { 'Contractor Grade (12 mil)': 1.89, 'Design Grade (20 mil)': 2.49, 'Premium (24+ mil)': 2.89 },
  ftile: { 'Contractor Grade': 2.75, 'Design Grade': 4.5, 'Premium': 6 },
  toilet: { 'Contractor Grade': 129, 'Design Grade': 209, 'Premium': 279 },
  van: { '24 in': { 'Contractor Grade': 149, 'Design Grade': 259, 'Premium': 379 }, '30 in': { 'Contractor Grade': 199, 'Design Grade': 359, 'Premium': 579 }, '36 in': { 'Contractor Grade': 259, 'Design Grade': 449, 'Premium': 649 }, '60 in': { 'Contractor Grade': 659, 'Design Grade': 899, 'Premium': 1199 } },
  vf: { 'Contractor Grade': 39.96, 'Design Grade': 99, 'Premium': 179 },
  mir: { 'Contractor Grade': 49.97, 'Design Grade': 79.98, 'Premium': 199.97 },
  light: { 'Vanity bar light': { 'Contractor Grade': 49.99, 'Design Grade': 79.99, 'Premium': 129 }, 'Ceiling light': { 'Contractor Grade': 29.99, 'Design Grade': 79.99, 'Premium': 129.99 } },
  fan: { 'Contractor Grade': 79, 'Design Grade': 129, 'Premium': 199 },
};

// Allowed answers. Anything else is dropped, numbers are clamped.
const KQ = {
  cab: ['Yes', 'No'], cabN: 'num', ctr: ['Yes', 'No'], ctrFt: 'num', sink: ['Single bowl', 'Double bowl'], bs: ['Yes', 'No'], cans: 'num',
  pend: ['Yes', 'No'], pendN: 'num', under: ['Yes', 'No'], app: ['Yes', 'No'], appG: ['Black or white', 'White', 'Stainless', 'High-end stainless'],
  floor: ['LVP', 'Tile', 'Keep the existing floor'], walls: ['Patch and paint only', 'Some walls replaced', 'All walls replaced'],
};
const BQ = {
  tub: ['Keep it', 'New tub and shower combo', 'New walk-in shower'], sw: ['Tile', 'One-piece surround'], valve: ['Yes', 'No', '1 handle', '2 handles', '3 handles'],
  door: ['Glass door', 'Curtain rod'], frame: ['Framed', 'Frameless'], floor: ['LVP', 'Tile', 'Keep the existing floor'], toilet: ['New', 'Keep'],
  bowl: ['Round', 'Elongated'], van: ['New', 'Keep'], sinks: ['Single sink', 'Double sink'], vw: ['24 in', '30 in', '36 in', '60 in'],
  vf: ['New', 'Keep'], mir: ['New', 'Keep'], light: ['Vanity light', 'Ceiling light', 'Both', 'Keep the existing lights', 'Vanity bar light'], fan: ['New', 'Keep', 'None'],
  walls: ['Patch and paint only', 'Some walls replaced', 'All walls replaced'],
};
const NUM_MAX = { cabN: 80, ctrFt: 120, cans: 40, pendN: 12 };

function clean(raw, spec) {
  const out = {}, a = raw && typeof raw === 'object' ? raw : {};
  for (const [k, allowed] of Object.entries(spec)) {
    const v = a[k];
    if (allowed === 'num') { const n = Math.round(+v); if (Number.isFinite(n) && n >= 0) out[k] = Math.min(n, NUM_MAX[k] || 100); }
    else if (allowed.includes(v)) out[k] = v;
  }
  return out;
}
function cleanSize(z) {
  const n = (v, d, max) => { const x = Math.round(+v); return Number.isFinite(x) && x > 0 ? Math.min(x, max) : d; };
  return { L: n(z && z.L, 0, 60), W: n(z && z.W, 0, 60), H: n(z && z.H, 8, 16) };
}
function dims(z) { return { floor: z.L * z.W, walls: 2 * (z.L + z.W) * z.H, paint: 2 * (z.L + z.W) * z.H + z.L * z.W }; }
function wallsDry(ch, d) { return ch === 'All walls replaced' ? d.walls : ch === 'Some walls replaced' ? Math.round(d.walls / 2) : 0; }

function kitchenPrice(a, finish, z) {
  const g = G[finish], d = dims(z); let m = 0, l = 0; const M = v => { m += v; }, Lb = v => { l += v; };
  if (a.cab === 'Yes') { const n = a.cabN || 0; M(KP.cab[g] * n); Lb(200 * n); }
  const cf = a.ctrFt || 0;
  if (a.ctr === 'Yes' && cf) { M(KP.ctr[g] * cf * 2); M(KP.fau[g] + 89.68); Lb(200); if (finish === 'Contractor' && a.sink) { M(KP.sink[a.sink]); Lb(KP.sink.lab); } }
  if (a.bs === 'Yes' && cf) { const q = cf * 1.5; M(KP.bs[g] * q); Lb(15 * q); }
  const c = a.cans || 0; M(40 * c); Lb(50 * c);
  if (a.pend === 'Yes') { const n = a.pendN || 0; M(KP.pend[g] * n); Lb(50 * n); }
  if (a.under === 'Yes' && cf) { M(2.5 * cf); Lb(15 * cf); }
  if (a.app === 'Yes' && a.appG) { M(KP.app[a.appG].reduce((x, y) => x + y, 0)); Lb(600); }
  if (a.floor === 'LVP') { M(BP.lvp[LVPG[finish]] * d.floor); Lb(5 * d.floor); } else if (a.floor === 'Tile') { M(BP.ftile[g] * d.floor); Lb(15 * d.floor); }
  const dw = wallsDry(a.walls, d); M((BP.dry.std + BP.dry.sup) * dw); Lb((6.5 - BP.dry.std - BP.dry.sup) * dw);
  M(0.75 * d.paint); Lb(3 * d.paint);
  return m * MU.mat + l * MU.lab;
}
function bathPrice(a, finish, z) {
  const g = G[finish], d = dims(z); let m = 0, l = 0; const M = v => { m += v; }, Lb = v => { l += v; };
  M(109);
  const dw = wallsDry(a.walls, d); M((BP.dry.mr + BP.dry.sup) * dw); Lb((6.5 - BP.dry.mr - BP.dry.sup) * dw);
  const newTub = a.tub && a.tub !== 'Keep it';
  if (newTub) { M(BP.tub[a.tub][g]); Lb(600); }
  if (a.sw === 'Tile') { const q = a.tub === 'New walk-in shower' ? 77 : 60; M(BP.tile[g] * q); Lb(15 * q); }
  else if (a.sw === 'One-piece surround') { M(BP.sur[g]); if (!newTub) Lb(359); }
  if (a.valve && a.valve !== 'No') { M(79.97); Lb(150); } // HIPSHOT_ROOM_V2: one-handle valve only (code), yes/no
  if (a.door === 'Curtain rod') Lb(59); else if (a.door === 'Glass door') { M(BP.door[g]); Lb(a.frame === 'Frameless' ? 900 : 579); }
  if (a.floor === 'LVP') { M(BP.lvp[LVPG[finish]] * d.floor + 39.98); Lb(5 * d.floor + 35); } else if (a.floor === 'Tile') { M(BP.ftile[g] * d.floor); Lb(15 * d.floor); }
  if (a.toilet === 'New') { M(BP.toilet[g] + 49.42); Lb(100); }
  const nv = a.van === 'New', nf = a.vf === 'New';
  const vw = a.sinks === 'Double sink' ? '60 in' : a.vw;
  if (nv && vw && BP.van[vw]) M(BP.van[vw][g] + 23.26);
  if (nf) M(BP.vf[g]);
  if (nv && nf) { M(57.94); Lb(389); } else if (nv) { Lb(200); M(57.94); Lb(100); } else if (nf) { Lb(100); M(57.94); Lb(100); }
  if (a.mir === 'New') { M(BP.mir[g]); Lb(50); }
  const vanL = a.light === 'Vanity light' || a.light === 'Vanity bar light' || a.light === 'Both', ceilL = a.light === 'Ceiling light' || a.light === 'Both';
  if (vanL) { M(BP.light['Vanity bar light'][g]); Lb(59); }
  if (ceilL) { M(BP.light['Ceiling light'][g]); Lb(59); }
  if (a.fan === 'New') { M(BP.fan[g]); Lb(59); }
  M(0.75 * d.paint); Lb(3 * d.paint);
  return m * MU.mat + l * MU.lab;
}
function rng(p) { const lo = Math.floor(p * 0.9 / 500) * 500; let hi = Math.ceil(p * 1.2 / 500) * 500; if (hi - lo < 2500) hi = lo + 2500; return [lo, hi]; }

function kitchenIncludes(a) {
  const x = [];
  if (a.cab === 'Yes') x.push('cabinets');
  if (a.ctr === 'Yes') x.push('countertops', 'sink and faucet');
  if (a.bs === 'Yes') x.push('backsplash');
  if ((a.cans || 0) > 0 || a.pend === 'Yes' || a.under === 'Yes') x.push('lighting');
  if (a.app === 'Yes' && a.appG) x.push(a.appG.toLowerCase() + ' appliances');
  if (a.floor && a.floor !== 'Keep the existing floor') x.push(a.floor + ' flooring');
  x.push(a.walls && a.walls !== 'Patch and paint only' ? 'new drywall and paint' : 'patch and paint');
  return x.join(', ');
}
function bathIncludes(a) {
  const x = [];
  if (a.tub && a.tub !== 'Keep it') x.push(a.tub.toLowerCase());
  if (a.sw) x.push(a.sw.toLowerCase() + ' shower walls');
  if (a.valve && a.valve !== 'No') x.push('new shower valve and trim');
  if (a.door) x.push(a.door === 'Glass door' ? (a.frame || '').toLowerCase() + ' glass door' : 'curtain rod');
  if (a.floor && a.floor !== 'Keep the existing floor') x.push(a.floor + ' flooring');
  if (a.toilet === 'New') x.push('toilet');
  if (a.van === 'New') x.push((a.sinks === 'Double sink' ? '60 in' : (a.vw || '')) + ' vanity');
  if (a.vf === 'New') x.push('vanity faucet');
  if (a.mir === 'New') x.push('mirror');
  if (a.light === 'Both') x.push('vanity light and ceiling light'); else if (a.light === 'Vanity light' || a.light === 'Vanity bar light') x.push('vanity light'); else if (a.light === 'Ceiling light') x.push('ceiling light');
  if (a.fan === 'New') x.push('exhaust fan');
  x.push(a.walls && a.walls !== 'Patch and paint only' ? 'moisture-resistant drywall and paint' : 'patch and paint');
  return x.join(', ').replace(/\s+/g, ' ').trim();
}

// body: { rooms: ['Kitchen','Full bath'], finish, size: { Kitchen: {L,W,H} }, a: { k: {...}, b: {...} } }
function quote(body) {
  const b = body && typeof body === 'object' ? body : {};
  const finish = FINISHES.includes(b.finish) ? b.finish : '';
  const rooms = Array.isArray(b.rooms) ? [...new Set(b.rooms.filter(r => LIVE_ROOMS.includes(r)))] : [];
  if (!finish) return { error: 'Pick a finish level.' };
  if (!rooms.length) return { error: 'Pick at least one room.' };
  const a = { k: clean(b.a && b.a.k, KQ), b: clean(b.a && b.a.b, BQ) };
  const size = {}, out = [];
  for (const r of rooms) {
    const z = cleanSize(b.size && b.size[r]);
    if (!z.L || !z.W) return { error: 'Enter the length and width for the ' + r.toLowerCase() + '.' };
    size[r] = z;
    const p = r === 'Kitchen' ? kitchenPrice(a.k, finish, z) : bathPrice(a.b, finish, z);
    const [low, high] = rng(p);
    out.push({ room: r, sqft: z.L * z.W, low, high, includes: r === 'Kitchen' ? kitchenIncludes(a.k) : bathIncludes(a.b) });
  }
  return { finish, rooms: out, low: out.reduce((s, x) => s + x.low, 0), high: out.reduce((s, x) => s + x.high, 0), answers: { rooms, finish, size, a } };
}

module.exports = { quote, LIVE_ROOMS, _test: { kitchenPrice, bathPrice, rng } };
