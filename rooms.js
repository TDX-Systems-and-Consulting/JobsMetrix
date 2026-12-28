// ============================================================
// ROOM_SIZES_V1 (Jason, sent by Travis 12/28/26): Jason's "Room Calculations" sheet, inside the job.
// Type a room's length and width; floor sq ft, wall sq ft and trim lf work themselves out, and the
// totals follow. Rooms in the estimate show up here on their own; other spaces can be added by hand.
//   floor = length x width   trim = distance around the room   walls = trim x ceiling height (8 ft
//   unless changed). Doors and windows are NOT taken out, same as the sheet.
// Saved at companies/{cid}/jobs/{jobId}/measurements/rooms as { rooms: { [id]: {name,l,w,h,order,hidden} } }.
// Row id 'g_<groupId>' = an estimate room (its name follows the estimate). Never changes a price by itself.
// ============================================================
(function (root) {
  'use strict';
  const RM_HEIGHT = 8;
  const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

  // 12.5, 12' 6", 12'6, 12ft 6in, 12 6/12 -> feet. Blank or nonsense -> null.
  function rmParse(v) {
    if (typeof v === 'number') return isFinite(v) && v > 0 ? v : null;
    let s = String(v == null ? '' : v).trim().toLowerCase().replace(/[’′`]/g, "'").replace(/[”″]|''/g, '"').replace(/,/g, '');
    if (!s) return null;
    s = s.replace(/feet|foot|ft\.?/g, "'").replace(/inches|inch|in\.?/g, '"');
    let m = s.match(/^(\d*\.?\d+)\s*'?$/);
    if (m) return Number(m[1]) > 0 ? Number(m[1]) : null;
    m = s.match(/^(?:(\d+)\s*'\s*)?(\d*\.?\d+)(?:\s+(\d+)\s*\/\s*(\d+))?\s*"?$/);
    if (!m || (!m[1] && !s.includes('"'))) return null;
    const inches = Number(m[2]) + (m[3] && Number(m[4]) ? Number(m[3]) / Number(m[4]) : 0);
    const ft = Number(m[1] || 0) + inches / 12;
    return ft > 0 ? Math.round(ft * 10000) / 10000 : null;
  }
  function rmCalc(r) {
    const l = rmParse(r && r.l), w = rmParse(r && r.w), h = rmParse(r && r.h) || RM_HEIGHT;
    if (!l || !w) return { ok: false, floor: 0, wall: 0, trim: 0, h };
    const trim = 2 * (l + w);
    return { ok: true, floor: round2(l * w), wall: round2(trim * h), trim: round2(trim), h };
  }
  function rmTotals(rows) {
    return rows.reduce((t, r) => { const c = rmCalc(r); if (c.ok) { t.floor += c.floor; t.wall += c.wall; t.trim += c.trim; t.count++; } return t; }, { floor: 0, wall: 0, trim: 0, count: 0 });
  }
  const NOT_ROOMS = /^(house-wide supplies|job standards?|global|mep|exterior|general)$/i;
  // Estimate rooms first, in estimate order, then the ones added by hand.
  function rmRows(saved, groups) {
    saved = saved || {};
    const rows = (groups || []).filter(g => !g.stdGroup && !g.autoHouse).map((g, i) => {
      const s = saved['g_' + g.id] || {};
      const hidden = s.hidden === undefined ? NOT_ROOMS.test(String(g.name || '').trim()) && !s.l && !s.w : !!s.hidden;
      return { id: 'g_' + g.id, name: g.name || 'Room', fromEstimate: true, l: s.l || '', w: s.w || '', h: s.h || '', hidden };
    });
    const live = new Set(rows.map(r => r.id));
    Object.keys(saved).filter(id => !live.has(id)).sort((a, b) => (saved[a].order || 0) - (saved[b].order || 0)).forEach(id => {
      const s = saved[id];
      if (id.startsWith('g_') && !s.l && !s.w) return; // estimate room was deleted before it was measured
      rows.push({ id, name: s.name || '', fromEstimate: false, l: s.l || '', w: s.w || '', h: s.h || '', hidden: false });
    });
    return rows;
  }
  // Rows copied out of Google Sheets or Excel: name, length, width (more columns are ignored).
  function rmPaste(text) {
    return String(text || '').replace(/\r/g, '').split('\n').map(line => line.split('\t')).map(c => {
      const nums = c.length < 3 || (rmParse(c[0]) && rmParse(c[1])) ? ['', c[0], c[1]] : [c[0], c[1], c[2]];
      return { name: String(nums[0] || '').trim(), l: rmParse(nums[1]), w: rmParse(nums[2]) };
    }).filter(r => r.l && r.w);
  }
  const api = { RM_HEIGHT, rmParse, rmCalc, rmTotals, rmRows, rmPaste };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }

  // ---------- screen ----------
  let _job = null, _unsub = null, _saved = {}, _open = false, _ready = false, _sig = '', _err = '', _showHidden = false;
  const _timers = {}, _pending = {};
  const E = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const N = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const ref = job => coll('jobs').doc(job).collection('measurements').doc('rooms');
  const groups = () => (typeof estGroups !== 'undefined' && Array.isArray(estGroups) ? estGroups : []);
  const rows = () => rmRows(_saved, groups());

  function watch() {
    const job = typeof conCurrentJobId !== 'undefined' ? conCurrentJobId : null;
    if (job === _job) return;
    flushAll();
    if (_unsub) _unsub();
    _job = job; _saved = {}; _ready = false; _sig = ''; _err = ''; _unsub = null; _showHidden = false;
    if (!job) return;
    _unsub = ref(job).onSnapshot(d => {
      if (job !== _job) return;
      const incoming = (d.exists && d.data().rooms) || {};
      // Keep what is being typed right now; everything else follows the saved copy.
      Object.keys(_pending).forEach(k => { const p = _pending[k]; if (p.job === job) incoming[p.id] = Object.assign({}, incoming[p.id], p.data); });
      _saved = incoming; _ready = true; draw(); refreshTree();
    }, e => { _err = 'Room sizes could not load: ' + e.message; _ready = true; draw(); });
  }
  let _treeSig = '';
  function refreshTree() { // room sizes shown on the estimate's room headings
    const s = JSON.stringify(rows().map(r => [r.id, r.l, r.w, r.h]));
    if (s === _treeSig) return; _treeSig = s;
    groups().forEach(g => { const el = document.getElementById('rmChip_' + g.id); if (el) el.textContent = chipText(g.id); });
  }
  function chipText(groupId) {
    const c = rmCalc(_saved['g_' + groupId]);
    return c.ok ? N(c.floor) + ' sq ft floor · ' + N(c.wall) + ' walls · ' + N(c.trim) + ' lf' : '';
  }
  root.rmGroupChip = id => `<span id="rmChip_${E(id)}" style="font-weight:500;font-size:.72rem;color:var(--muted);margin-left:8px">${E(chipText(id))}</span>`;

  function setState(t) { const el = document.getElementById('rmState'); if (el) el.textContent = t; }
  function push(key) {
    const p = _pending[key]; if (!p) return Promise.resolve();
    clearTimeout(_timers[key]); delete _timers[key];
    const patch = {}; Object.keys(p.data).forEach(k => { patch[k] = p.data[k]; });
    setState('Saving…');
    return ref(p.job).set({ rooms: { [p.id]: patch }, updatedAt: firebase.firestore.FieldValue.serverTimestamp(), updatedBy: (typeof conCurrentUser !== 'undefined' && conCurrentUser && conCurrentUser.email) || '' }, { merge: true })
      .then(() => { if (_pending[key] === p) delete _pending[key]; setState('Saved'); })
      .catch(e => { setState('Not saved: ' + e.message); });
  }
  function flushAll() { Object.keys(_pending).forEach(push); }
  function save(id, data, now) {
    const job = _job; if (!job) return;
    _saved[id] = Object.assign({}, _saved[id], data);
    const key = job + '|' + id, prev = _pending[key];
    _pending[key] = { job, id, data: Object.assign({}, prev && prev.data, data) };
    clearTimeout(_timers[key]);
    if (now) return push(key);
    setState('Saving…'); _timers[key] = setTimeout(() => push(key), 600);
  }
  window.addEventListener('pagehide', flushAll);

  const cell = 'padding:6px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums';
  const lineText = c => c.ok ? `${N(c.floor)} floor · ${N(c.wall)} walls · ${N(c.trim)} lf` : '';
  function rowHtml(r) {
    const c = rmCalc(r);
    const inp = (f, v, ph, label) => `<input data-rm="${f}" value="${E(v)}" placeholder="${ph}" aria-label="${label} of ${E(r.name || 'room')}" inputmode="${f === 'name' ? 'text' : 'decimal'}" autocomplete="off" style="width:100%;min-width:${f === 'name' ? 96 : 54}px;box-sizing:border-box;padding:7px 8px;font-size:.86rem;text-align:${f === 'name' ? 'left' : 'right'}">`;
    return `<tr data-rmrow="${E(r.id)}">
      <td style="${cell};text-align:left">${r.fromEstimate ? `<span style="font-weight:600;white-space:normal">${E(r.name)}</span>` : inp('name', r.name, 'Room name', 'Name')}<div class="rm-phone small muted" data-out="line" style="white-space:normal;padding-top:3px">${lineText(c)}</div></td>
      <td style="${cell}">${inp('l', r.l, 'ft', 'Length')}</td><td style="${cell}">${inp('w', r.w, 'ft', 'Width')}</td>
      <td style="${cell}">${inp('h', r.h, String(RM_HEIGHT), 'Ceiling height')}</td>
      <td class="rm-wide" style="${cell}" data-out="floor">${c.ok ? N(c.floor) : '—'}</td><td class="rm-wide" style="${cell}" data-out="wall">${c.ok ? N(c.wall) : '—'}</td><td class="rm-wide" style="${cell}" data-out="trim">${c.ok ? N(c.trim) : '—'}</td>
      <td style="${cell}"><button type="button" class="btn" data-rmdel="1" title="${r.fromEstimate ? 'Not a room: hide it from this list' : 'Remove this room'}" aria-label="Remove ${E(r.name || 'room')}" style="padding:3px 8px;font-size:.74rem">✕</button></td></tr>`;
  }
  const totalText = t => t.count ? `${N(t.floor)} sq ft floor · ${N(t.wall)} sq ft walls · ${N(t.trim)} lf trim` : 'No sizes entered yet';

  function draw() {
    const box = document.getElementById('roomSizes'); if (!box) return;
    const all = rows(), shown = all.filter(r => !r.hidden || _showHidden), hidden = all.filter(r => r.hidden).length;
    const sig = JSON.stringify([_job, _open, _ready, _err, _showHidden, hidden, shown.map(r => [r.id, r.name, r.fromEstimate])]);
    if (sig !== _sig || !box.firstChild) {
      const a = document.activeElement, tr = a && box.contains(a) && a.closest('[data-rmrow]');
      const keep = tr ? { id: tr.dataset.rmrow, f: a.dataset.rm, s: a.selectionStart } : null;
      _sig = sig;
      box.innerHTML = `<style>.rm-phone{display:none}@media(max-width:700px){#roomSizes .rm-wide{display:none}#roomSizes .rm-phone{display:block}#roomSizes td,#roomSizes th{padding-left:3px!important;padding-right:3px!important}}</style><div style="border:1px solid var(--line);border-radius:12px;margin-bottom:12px;overflow:hidden">
        <button type="button" onclick="rmToggle()" aria-expanded="${_open}" style="width:100%;display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:11px 14px;background:rgba(37,99,235,.08);border:0;color:var(--text);font-size:.88rem;text-align:left;cursor:pointer">
          <b>📐 Room Sizes</b><span id="rmTop" class="small muted"></span><span style="margin-left:auto">${_open ? '▲' : '▼'}</span></button>
        ${_open ? `<div style="padding:12px 14px">
          <div class="small muted" style="margin-bottom:8px;line-height:1.5">Type length and width in feet (12.5 or 12'6"). Estimate rooms show up here on their own. Walls use ${RM_HEIGHT} ft ceilings unless you change it, and doors and windows aren't taken out. You can paste rows straight from a Google Sheet.</div>
          ${_err ? `<div style="color:#ef5350;font-size:.82rem;margin-bottom:8px">${E(_err)}</div>` : ''}
          ${_ready ? `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:.86rem"><thead><tr>${['Room', 'Length', 'Width', 'Ceiling', 'Floor (sq ft)', 'Walls (sq ft)', 'Trim (lf)', ''].map((h, i) => `<th class="${i > 3 && i < 7 ? 'rm-wide' : ''}" style="${cell};${i ? '' : 'text-align:left;'}font-size:.72rem;color:var(--muted)">${h}</th>`).join('')}</tr></thead>
            <tbody>${shown.map(rowHtml).join('') || `<tr><td colspan="8" style="padding:14px;text-align:center;color:var(--muted)">No rooms yet. Add one below.</td></tr>`}</tbody>
            <tfoot><tr style="font-weight:800"><td style="${cell};text-align:left" colspan="4">Whole house<div class="rm-phone" id="rmLine" style="white-space:normal;padding-top:3px"></div></td><td class="rm-wide" style="${cell}" id="rmF"></td><td class="rm-wide" style="${cell}" id="rmW"></td><td class="rm-wide" style="${cell}" id="rmT"></td><td style="${cell}"></td></tr></tfoot></table></div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px"><button type="button" class="btn-amber" onclick="rmAdd()" style="padding:6px 14px;font-size:.82rem">+ Add a room</button>
            ${hidden ? `<button type="button" class="btn" onclick="rmHidden()" style="padding:6px 12px;font-size:.78rem">${_showHidden ? 'Hide' : 'Show'} ${hidden} left out</button>` : ''}<span id="rmState" class="small muted" role="status"></span></div>` : '<div class="small muted">Loading…</div>'}
        </div>` : ''}</div>`;
      if (keep) { const el = box.querySelector(`[data-rmrow="${CSS.escape(keep.id)}"] [data-rm="${keep.f}"]`); if (el) { el.focus(); try { el.setSelectionRange(keep.s, keep.s); } catch (_) {} } }
    } else {
      shown.forEach(r => { const tr = box.querySelector(`[data-rmrow="${CSS.escape(r.id)}"]`); if (!tr) return;
        ['l', 'w', 'h'].forEach(f => { const el = tr.querySelector(`[data-rm="${f}"]`); if (el && el !== document.activeElement && el.value !== String(r[f])) el.value = r[f]; }); });
    }
    numbers();
  }
  function numbers() {
    const box = document.getElementById('roomSizes'); if (!box) return;
    const all = rows();
    all.forEach(r => { const tr = box.querySelector(`[data-rmrow="${CSS.escape(r.id)}"]`); if (!tr) return; const c = rmCalc(r);
      ['floor', 'wall', 'trim'].forEach(k => { tr.querySelector(`[data-out="${k}"]`).textContent = c.ok ? N(c[k]) : '—'; });
      tr.querySelector('[data-out="line"]').textContent = lineText(c);
      ['l', 'w', 'h'].forEach(f => { const el = tr.querySelector(`[data-rm="${f}"]`); el.style.outline = el.value.trim() && !rmParse(el.value) ? '2px solid #ef5350' : ''; }); });
    const t = rmTotals(all.filter(r => !r.hidden)), set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('rmTop', _ready ? totalText(t) : 'Loading…'); set('rmF', N(t.floor)); set('rmW', N(t.wall)); set('rmT', N(t.trim)); set('rmLine', totalText(t));
  }
  const newId = () => 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  root.rmToggle = () => { _open = !_open; draw(); };
  root.rmHidden = () => { _showHidden = !_showHidden; draw(); };
  root.rmAdd = () => { const id = newId(); save(id, { name: '', l: '', w: '', h: '', order: Date.now() }, true); draw();
    const el = document.querySelector(`[data-rmrow="${id}"] input`); if (el) el.focus(); };

  document.addEventListener('input', e => {
    const f = e.target.dataset && e.target.dataset.rm, tr = f && e.target.closest('[data-rmrow]'); if (!tr) return;
    const est = rows().find(r => r.id === tr.dataset.rmrow && r.fromEstimate); // keep the name, in case the estimate room is deleted later
    save(tr.dataset.rmrow, Object.assign({ [f]: e.target.value.slice(0, 80) }, est ? { name: est.name } : {}));
    if (f === 'name') { _sig = JSON.stringify([_job, _open, _ready, _err, _showHidden, rows().filter(r => r.hidden).length, rows().filter(r => !r.hidden || _showHidden).map(r => [r.id, r.name, r.fromEstimate])]); return; }
    numbers(); refreshTree();
  });
  document.addEventListener('click', async e => {
    const b = e.target.closest && e.target.closest('[data-rmdel]'); if (!b) return;
    const id = b.closest('[data-rmrow]').dataset.rmrow, r = rows().find(x => x.id === id); if (!r) return;
    if (r.fromEstimate) { save(id, { hidden: !r.hidden }, true); draw(); return; }
    if ((r.l || r.w) && !confirm('Remove "' + (r.name || 'this room') + '" and its size?')) return;
    const key = _job + '|' + id; clearTimeout(_timers[key]); delete _timers[key]; delete _pending[key]; delete _saved[id]; draw(); refreshTree();
    try { await ref(_job).update({ ['rooms.' + id]: firebase.firestore.FieldValue.delete() }); setState('Saved'); } catch (err) { setState('Not removed: ' + err.message); }
  });
  document.addEventListener('paste', e => {
    if (!e.target.dataset || !e.target.dataset.rm) return;
    const text = (e.clipboardData && e.clipboardData.getData('text')) || ''; if (!/[\t\n]/.test(text.trim())) return;
    const list = rmPaste(text); if (!list.length) return;
    e.preventDefault();
    const here = rows(), now = Date.now(), tr = e.target.closest('[data-rmrow]');
    const at = tr && here.find(r => r.id === tr.dataset.rmrow); // an empty row someone pastes into takes the first room
    let spare = at && !at.fromEstimate && !at.l && !at.w && !String(at.name).trim() ? at.id : null;
    list.forEach((p, i) => { // a pasted name that matches an estimate room fills that room in
      const hit = p.name && here.find(r => String(r.name).trim().toLowerCase() === p.name.toLowerCase() && !r.l && !r.w);
      if (hit) { hit.l = p.l; save(hit.id, { name: hit.name, l: String(p.l), w: String(p.w), hidden: false }, true); return; }
      save(spare || newId(), { name: p.name || 'Room ' + (here.length + i + (spare ? 0 : 1)), l: String(p.l), w: String(p.w), h: '', order: now + i }, true);
      spare = null;
    });
    e.target.blur(); draw(); refreshTree();
  });

  // Line item form: put a room's size in the quantity box. Only when picked, never on its own.
  root.rmFillPicker = groupId => {
    const wrap = document.getElementById('estItemRoomWrap'), sel = document.getElementById('estItemRoomSize'); if (!wrap || !sel) return;
    const list = rows().filter(r => !r.hidden && rmCalc(r).ok); wrap.style.display = list.length ? '' : 'none'; if (!list.length) return;
    const mine = list.filter(r => r.id === 'g_' + groupId), rest = list.filter(r => r.id !== 'g_' + groupId);
    const og = (name, c) => `<optgroup label="${E(name)}"><option value="sf|${round2(c.floor)}">Floor: ${N(c.floor)} sq ft</option><option value="sf|${round2(c.wall)}">Walls: ${N(c.wall)} sq ft</option><option value="lf|${round2(c.trim)}">Trim: ${N(c.trim)} lf</option></optgroup>`;
    sel.innerHTML = '<option value="">Use a room size…</option>' + mine.map(r => og(r.name, rmCalc(r))).join('') + og('Whole house', rmTotals(list)) + rest.map(r => og(r.name || 'Room', rmCalc(r))).join('');
  };
  root.rmUseSize = sel => {
    const [unit, qty] = String(sel.value || '').split('|'); if (!qty) return;
    const q = document.getElementById('estItemQty'), u = document.getElementById('estItemUnit');
    q.value = qty; if (u && [...u.options].some(o => o.value === unit)) u.value = unit;
    q.dispatchEvent(new Event('input', { bubbles: true }));
  };
  root.rmSync = () => { watch(); draw(); };
})(typeof window !== 'undefined' ? window : globalThis);
