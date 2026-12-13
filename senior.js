// ============================================================
// SENIOR_CARE_V1 (Travis 12/12/26): 7 Pillars Senior Home Care subscriptions.
// Members (plan, home details, family who gets reports), quarterly visits with
// a checklist + photos + findings, a one-tap family report email, repair
// findings turned into a lead at 10% off labor, and the money view.
// Data: companies/{cid}/jobs/_senior/{members|visits}. Photos go to the
// existing job photo Storage path (jobs/_senior/photos/...).
// ============================================================
const SC_DOC = '_senior';
const scColl = name => coll('jobs').doc(SC_DOC).collection(name);
const SC_PLANS = { Essential: 50, Enhanced: 75 };
const SC_TECH_RATE = 60;           // $/hr cost for the tech (sub rate)
const SC_VISITS_PER_YEAR = 4;
const SC_CHECKLIST = [
  { key: 'filter', label: 'Replace furnace filter', plan: 'Essential' },
  { key: 'smoke', label: 'Test smoke detectors (replace batteries on visits 1 and 3)', plan: 'Essential' },
  { key: 'co', label: 'Test CO detectors', plan: 'Essential' },
  { key: 'thermo', label: 'Thermostat working (replace battery on visits 1 and 3)', plan: 'Essential' },
  { key: 'waterheater', label: 'Water heater: no leaks, rust or odd noise', plan: 'Essential' },
  { key: 'leaks', label: 'Look under every sink and around toilets for leaks', plan: 'Essential' },
  { key: 'gfci', label: 'Test GFCI outlets (kitchen, baths, garage, exterior)', plan: 'Essential' },
  { key: 'doors', label: 'Doors and locks open, close and latch', plan: 'Essential' },
  { key: 'trips', label: 'Trip hazards: rugs, cords, loose flooring, stair rails', plan: 'Essential' },
  { key: 'exterior', label: 'Exterior walk: gutters (from the ground), steps, walkways', plan: 'Essential' },
  { key: 'bulbs', label: 'Replace burned-out light bulbs', plan: 'Enhanced' },
  { key: 'toiletseats', label: 'Adjust / tighten loose toilet seats', plan: 'Enhanced' },
  { key: 'hardware', label: 'Tighten loose door and cabinet hardware', plan: 'Enhanced' },
  { key: 'dryervent', label: 'Dryer exhaust vent cleaning (once a year, visit 1)', plan: 'Enhanced' }
];
let _scTab = 'visits', _scMembers = [], _scVisits = [], _scEditMember = null, _scOpenVisit = null, _scPending = [];

const scEsc = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
const scMoney = n => '$' + (Math.round((Number(n) || 0) * 100) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const scToday = () => new Date().toISOString().slice(0, 10);
function scAddMonths(ymd, m) { const d = new Date(ymd + 'T12:00:00'); d.setMonth(d.getMonth() + m); return d.toISOString().slice(0, 10); }
const scCanMoney = () => (typeof canViewFinancialsTab === 'function' ? canViewFinancialsTab() : true);

async function scLoad() {
  const [m, v] = await Promise.all([scColl('members').get(), scColl('visits').get()]);
  _scMembers = m.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  _scVisits = v.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.due || '').localeCompare(b.due || ''));
}

async function renderSeniorCare() {
  const page = document.getElementById('ktPageSenior'); if (!page) return;
  page.innerHTML = '<div class="small muted" style="padding:20px">Loading Senior Care…</div>';
  try { await scLoad(); } catch (e) { page.innerHTML = `<div style="padding:20px;color:#ef5350">Could not load Senior Care: ${scEsc(e.message)}</div>`; return; }
  scRender();
}
window.renderSeniorCare = renderSeniorCare;

function scRender() {
  const page = document.getElementById('ktPageSenior'); if (!page) return;
  const tabs = [['visits', '🗓 Visits'], ['members', '👵 Members']].concat(scCanMoney() ? [['money', '💵 Money']] : []);
  const active = _scMembers.filter(m => m.status !== 'Cancelled' && m.status !== 'Paused');
  const mrr = active.reduce((s, m) => s + (SC_PLANS[m.plan] || 0), 0);
  page.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      <div><div style="font-size:1.25rem;font-weight:800">🏡 Senior Care Subscription</div>
        <div class="small muted">7 Pillars Senior Home Care — Essential $50/mo · Enhanced $75/mo · ${active.length} active member${active.length !== 1 ? 's' : ''}${scCanMoney() ? ' · ' + scMoney(mrr) + '/mo' : ''}</div></div>
      <button class="btn-amber" onclick="scEditMember(null)">+ New Member</button>
    </div>
    <div style="display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap">${tabs.map(([k, l]) => `<button class="${_scTab === k ? 'btn-amber' : 'btn'}" style="padding:6px 14px" onclick="scSetTab('${k}')">${l}</button>`).join('')}</div>
    <div id="scBody"></div>`;
  const body = document.getElementById('scBody');
  if (_scEditMember) body.innerHTML = scMemberForm(_scEditMember);
  else if (_scOpenVisit) body.innerHTML = scVisitForm(_scOpenVisit);
  else if (_scTab === 'members') body.innerHTML = scMembersHtml();
  else if (_scTab === 'money') body.innerHTML = scMoneyHtml();
  else body.innerHTML = scVisitsHtml();
}
function scSetTab(t) { _scTab = t; _scEditMember = null; _scOpenVisit = null; scRender(); }
window.scSetTab = scSetTab;

// ── Members ─────────────────────────────────────────────
function scMembersHtml() {
  if (!_scMembers.length) return `<div class="kt-card" style="padding:20px;text-align:center"><div style="font-weight:700;margin-bottom:6px">No members yet</div><div class="small muted">Click + New Member to sign up your first senior. Their 4 visits for the year are scheduled automatically.</div></div>`;
  return `<div class="kt-card" style="padding:0;overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:.86rem">
    <thead><tr style="text-align:left;border-bottom:1px solid var(--line)"><th style="padding:10px">Member</th><th>Plan</th><th>Area</th><th>Started</th><th>Status</th><th>Next visit</th><th>Family reports</th></tr></thead>
    <tbody>${_scMembers.map(m => {
      const next = _scVisits.find(v => v.memberId === m.id && v.status === 'Scheduled');
      const fam = (m.family || []).filter(f => f.getsReports && f.email).length;
      return `<tr style="border-bottom:1px solid var(--line);cursor:pointer" onclick="scEditMember('${m.id}')">
        <td style="padding:10px"><b>${scEsc(m.name)}</b><div class="small muted">${scEsc(m.address || '')}</div></td>
        <td>${scEsc(m.plan)}</td><td>${scEsc(m.zip || '')}</td><td>${scEsc(m.startDate || '')}</td>
        <td>${scEsc(m.status || 'Active')}${m.agreementSigned ? '' : ' <span style="color:#f59e0b" title="No signed agreement">⚠</span>'}</td>
        <td>${next ? scEsc(next.scheduledDate || next.due) : '—'}</td><td>${fam}</td></tr>`;
    }).join('')}</tbody></table></div>`;
}
function scEditMember(id) {
  const m = id ? _scMembers.find(x => x.id === id) : null;
  _scEditMember = m ? JSON.parse(JSON.stringify(m)) : { plan: 'Essential', status: 'Active', startDate: scToday(), autopay: true, home: {}, family: [{ name: '', relation: '', email: '', phone: '', getsReports: true }] };
  _scOpenVisit = null; scRender();
}
window.scEditMember = scEditMember;
function scMemberForm(m) {
  const h = m.home || {};
  const inp = (id, label, val, type, ph) => `<label style="display:block;font-size:.78rem;color:var(--muted);margin-bottom:8px">${label}<input id="${id}" type="${type || 'text'}" value="${scEsc(val == null ? '' : val)}" placeholder="${ph || ''}" style="width:100%;padding:8px;margin-top:3px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:8px"></label>`;
  const sel = (id, label, val, opts) => `<label style="display:block;font-size:.78rem;color:var(--muted);margin-bottom:8px">${label}<select id="${id}" style="width:100%;padding:8px;margin-top:3px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:8px">${opts.map(o => `<option ${o === val ? 'selected' : ''}>${o}</option>`).join('')}</select></label>`;
  const fam = (m.family || []).map((f, i) => `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;align-items:end;padding:8px 0;border-bottom:1px dashed var(--line)">
      ${inp('scF_name_' + i, 'Name', f.name)}${inp('scF_rel_' + i, 'Relationship', f.relation, 'text', 'Daughter, son…')}${inp('scF_email_' + i, 'Email', f.email, 'email')}${inp('scF_phone_' + i, 'Phone', f.phone, 'tel')}
      <label style="font-size:.8rem;margin-bottom:12px"><input type="checkbox" id="scF_rep_${i}" ${f.getsReports ? 'checked' : ''}> Gets visit reports</label></div>`).join('');
  return `<div class="kt-card" style="padding:16px">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px"><div style="font-weight:800">${m.id ? 'Edit member' : 'New member'}</div><button class="btn" onclick="scSetTab('members')">✕ Close</button></div>
    <div style="font-weight:700;margin:6px 0">Member</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 12px">
      ${inp('scName', 'Name *', m.name)}${inp('scPhone', 'Phone', m.phone, 'tel')}${inp('scEmail', 'Email (gets reports too)', m.email, 'email')}
      ${inp('scAddress', 'Address *', m.address)}${inp('scZip', 'ZIP (visits are grouped by ZIP)', m.zip)}
      ${sel('scPlan', 'Plan', m.plan, ['Essential', 'Enhanced'])}${sel('scStatus', 'Status', m.status || 'Active', ['Active', 'Paused', 'Cancelled'])}
      ${inp('scStart', 'Start date', m.startDate, 'date')}
    </div>
    <div style="display:flex;gap:18px;flex-wrap:wrap;margin:4px 0 10px;font-size:.85rem">
      <label><input type="checkbox" id="scAgree" ${m.agreementSigned ? 'checked' : ''}> Signed member agreement on file (12-month minimum)</label>
      <label><input type="checkbox" id="scAutopay" ${m.autopay ? 'checked' : ''}> Autopay set up in QuickBooks</label>
    </div>
    <div style="font-weight:700;margin:10px 0 6px">Home details <span class="small muted">(so every visit brings the right supplies)</span></div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:0 12px">
      ${inp('scFilter', 'Furnace filter size', h.filterSize, 'text', '16x25x1')}${inp('scFilterQty', 'Filters per visit', h.filterQty, 'number')}
      ${inp('scSmoke', 'Smoke detectors', h.smokeCount, 'number')}${inp('scCO', 'CO detectors', h.coCount, 'number')}
      ${inp('scThermo', 'Thermostat model / battery', h.thermostat, 'text', 'Honeywell, 2x AAA')}${inp('scKey', 'Entry / key / lockbox', h.keyLocation)}
    </div>
    <label style="display:block;font-size:.78rem;color:var(--muted)">Notes<textarea id="scNotes" rows="2" style="width:100%;padding:8px;margin-top:3px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:8px">${scEsc(m.notes || '')}</textarea></label>
    <div style="font-weight:700;margin:12px 0 2px">Family / authorized contacts</div>${fam}
    <button class="btn" style="margin:8px 0" onclick="scAddFamily()">+ Add family member</button>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap">
      ${m.id ? `<button class="btn" onclick="scScheduleYear('${m.id}')">🗓 Schedule next 4 visits</button>` : ''}
      <button class="btn-amber" onclick="scSaveMember()">💾 Save member</button></div>
  </div>`;
}
function scReadMemberForm() {
  const v = id => (document.getElementById(id) || {}).value || '';
  const m = _scEditMember;
  m.name = v('scName').trim(); m.phone = v('scPhone').trim(); m.email = v('scEmail').trim(); m.address = v('scAddress').trim(); m.zip = v('scZip').trim();
  m.plan = v('scPlan'); m.status = v('scStatus'); m.startDate = v('scStart') || scToday();
  m.agreementSigned = !!document.getElementById('scAgree')?.checked; m.autopay = !!document.getElementById('scAutopay')?.checked;
  m.home = { filterSize: v('scFilter').trim(), filterQty: Number(v('scFilterQty')) || 1, smokeCount: Number(v('scSmoke')) || 0, coCount: Number(v('scCO')) || 0, thermostat: v('scThermo').trim(), keyLocation: v('scKey').trim() };
  m.notes = v('scNotes').trim();
  m.family = (m.family || []).map((f, i) => ({ name: v('scF_name_' + i).trim(), relation: v('scF_rel_' + i).trim(), email: v('scF_email_' + i).trim(), phone: v('scF_phone_' + i).trim(), getsReports: !!document.getElementById('scF_rep_' + i)?.checked })).filter(f => f.name || f.email || f.phone);
}
function scAddFamily() { scReadMemberForm(); _scEditMember.family.push({ name: '', relation: '', email: '', phone: '', getsReports: true }); scRender(); }
window.scAddFamily = scAddFamily;
async function scSaveMember() {
  scReadMemberForm(); const m = _scEditMember;
  if (!m.name || !m.address) { alert('Name and address are required.'); return; }
  const data = { name: m.name, phone: m.phone, email: m.email, address: m.address, zip: m.zip, plan: m.plan, status: m.status, startDate: m.startDate, agreementSigned: m.agreementSigned, autopay: m.autopay, home: m.home, notes: m.notes, family: m.family, updatedAt: Date.now() };
  try {
    let id = m.id;
    if (id) await scColl('members').doc(id).update(data);
    else { data.createdAt = Date.now(); id = (await scColl('members').add(data)).id; }
    if (!m.id) await scScheduleYear(id, true, data);
    _scEditMember = null; _scTab = 'members'; await scLoad(); scRender();
  } catch (e) { alert('Could not save member: ' + e.message); }
}
window.scSaveMember = scSaveMember;
// Schedules 4 quarterly visits starting at the member's start date (or after their last visit).
async function scScheduleYear(memberId, quiet, mData) {
  const m = mData || _scMembers.find(x => x.id === memberId); if (!m) return;
  const mine = _scVisits.filter(v => v.memberId === memberId).sort((a, b) => (a.due || '').localeCompare(b.due || ''));
  const start = mine.length ? scAddMonths(mine[mine.length - 1].due, 3) : (m.startDate || scToday());
  const n0 = mine.length;
  const b = conDb.batch();
  for (let i = 0; i < SC_VISITS_PER_YEAR; i++) {
    b.set(scColl('visits').doc(), { memberId, memberName: m.name, address: m.address || '', zip: m.zip || '', plan: m.plan, due: scAddMonths(start, i * 3), scheduledDate: '', visitNo: ((n0 + i) % 4) + 1, status: 'Scheduled', checklist: {}, findings: [], photos: [], createdAt: Date.now() });
  }
  await b.commit();
  if (!quiet) { alert('4 visits scheduled, every 3 months.'); _scEditMember = null; _scTab = 'visits'; await scLoad(); scRender(); }
}
window.scScheduleYear = scScheduleYear;

// ── Visits ──────────────────────────────────────────────
function scVisitsHtml() {
  const open = _scVisits.filter(v => v.status === 'Scheduled');
  if (!open.length) return `<div class="kt-card small muted" style="padding:20px;text-align:center">No visits scheduled. Add a member and their year of visits is scheduled automatically.</div>`;
  const today = scToday(), soon = scAddMonths(today, 1);
  const byZip = {};
  open.forEach(v => { (byZip[v.zip || 'No ZIP'] = byZip[v.zip || 'No ZIP'] || []).push(v); });
  return `<div class="small muted" style="margin-bottom:8px">Grouped by ZIP so one tech can knock out several homes in a day. Red = overdue, amber = due in the next 30 days.</div>` +
    Object.keys(byZip).sort().map(z => `<div class="kt-card" style="padding:12px;margin-bottom:10px">
      <div style="font-weight:800;margin-bottom:6px">📍 ${scEsc(z)} <span class="small muted">· ${byZip[z].length} visit${byZip[z].length !== 1 ? 's' : ''}</span></div>
      ${byZip[z].map(v => { const late = (v.scheduledDate || v.due) < today, near = (v.scheduledDate || v.due) <= soon;
        return `<div onclick="scOpenVisit('${v.id}')" style="display:flex;justify-content:space-between;gap:10px;padding:8px;border-top:1px solid var(--line);cursor:pointer">
          <span><b>${scEsc(v.memberName)}</b> <span class="small muted">· ${scEsc(v.plan)} · visit ${v.visitNo || ''} of 4 · ${scEsc(v.address || '')}</span></span>
          <span style="white-space:nowrap;font-weight:700;color:${late ? '#ef5350' : near ? '#f59e0b' : 'var(--text)'}">${scEsc(v.scheduledDate ? 'Scheduled ' + v.scheduledDate : 'Due ' + v.due)}</span></div>`; }).join('')}
    </div>`).join('') + scDoneHtml();
}
function scDoneHtml() {
  const done = _scVisits.filter(v => v.status === 'Done').sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0)).slice(0, 20);
  if (!done.length) return '';
  return `<div style="font-weight:800;margin:16px 0 6px">✅ Recently completed</div><div class="kt-card" style="padding:4px 12px">${done.map(v => `<div onclick="scOpenVisit('${v.id}')" style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--line);cursor:pointer"><span>${scEsc(v.memberName)} <span class="small muted">· visit ${v.visitNo || ''}</span></span><span class="small muted">${new Date(v.completedAt || 0).toLocaleDateString()}${v.reportSentAt ? ' · report sent' : ' · report not sent'}</span></div>`).join('')}</div>`;
}
function scOpenVisit(id) { _scOpenVisit = JSON.parse(JSON.stringify(_scVisits.find(v => v.id === id))); _scPending = []; _scEditMember = null; scRender(); }
window.scOpenVisit = scOpenVisit;
function scItemsFor(v) { return SC_CHECKLIST.filter(c => c.plan === 'Essential' || v.plan === 'Enhanced'); }
function scVisitForm(v) {
  const m = _scMembers.find(x => x.id === v.memberId) || {}; const h = m.home || {};
  const items = scItemsFor(v);
  const done = v.status === 'Done';
  const fnd = (v.findings || []);
  return `<div class="kt-card" style="padding:16px">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:8px"><div>
      <div style="font-weight:800;font-size:1.05rem">${scEsc(v.memberName)} — visit ${v.visitNo || ''} of 4 (${scEsc(v.plan)})</div>
      <div class="small muted">${scEsc(v.address || '')} · due ${scEsc(v.due)}${m.phone ? ' · ' + scEsc(m.phone) : ''}</div>
      <div class="small muted">Bring: ${h.filterQty || 1}× ${scEsc(h.filterSize || 'filter (size not on file)')} · ${h.smokeCount || 0} smoke / ${h.coCount || 0} CO detectors · thermostat: ${scEsc(h.thermostat || '—')} · entry: ${scEsc(h.keyLocation || '—')}</div></div>
      <button class="btn" onclick="scSetTab('visits')">✕ Close</button></div>
    <label style="display:block;font-size:.78rem;color:var(--muted);max-width:220px;margin-bottom:10px">Scheduled date<input id="scVDate" type="date" value="${scEsc(v.scheduledDate || '')}" style="width:100%;padding:8px;margin-top:3px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:8px"></label>
    <div style="font-weight:700;margin:6px 0">Checklist</div>
    ${items.map(c => { const s = (v.checklist || {})[c.key] || {}; return `<div style="display:flex;gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid var(--line);flex-wrap:wrap">
      <label style="flex:1;min-width:220px"><input type="checkbox" id="scC_${c.key}" ${s.done ? 'checked' : ''}> ${scEsc(c.label)}${c.plan === 'Enhanced' ? ' <span class="small muted">(Enhanced)</span>' : ''}</label>
      <input id="scCN_${c.key}" value="${scEsc(s.note || '')}" placeholder="note" style="flex:1;min-width:160px;padding:6px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:6px"></div>`; }).join('')}
    <div style="font-weight:700;margin:14px 0 6px">Findings <span class="small muted">(Found / Fixed / Recommend — Recommend items can become a repair lead at 10% off labor)</span></div>
    <div id="scFindings">${fnd.map((f, i) => scFindingRow(f, i)).join('')}</div>
    <button class="btn" onclick="scAddFinding()">+ Add finding</button>
    <div style="font-weight:700;margin:14px 0 6px">Photos</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">${(v.photos || []).map(p => `<img src="${scEsc(p.url)}" style="width:84px;height:84px;object-fit:cover;border-radius:8px" onclick="window.open('${scEsc(p.url)}','_blank')">`).join('')}${_scPending.map(p => `<img src="${p.dataUrl}" style="width:84px;height:84px;object-fit:cover;border-radius:8px;opacity:.6">`).join('')}</div>
    <input type="file" accept="image/*" multiple onchange="scAddPhotos(this)">
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:14px">
      ${[['scVOn', 'Minutes on site', v.minutesOnSite], ['scVDrive', 'Minutes driving', v.minutesDrive], ['scVMat', 'Supplies used ($ cost)', v.materialsCost], ['scVTech', 'Tech', v.tech]].map(([id, l, val]) => `<label style="font-size:.78rem;color:var(--muted)">${l}<input id="${id}" ${id === 'scVTech' ? '' : 'type="number"'} value="${scEsc(val == null ? '' : val)}" style="width:100%;padding:8px;margin-top:3px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:8px"></label>`).join('')}
    </div>
    <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:14px">
      <button class="btn" onclick="scSaveVisit(false)">💾 Save</button>
      ${fnd.some(f => f.type === 'Recommend') ? `<button class="btn" onclick="scRepairLead()">${v.repairLeadId ? '🔁 Repair lead created' : '🛠 Create repair lead (10% off labor)'}</button>` : ''}
      <button class="btn-amber" onclick="scSaveVisit(true)">${done ? '📧 Resend family report' : '✅ Complete + send family report'}</button></div>
  </div>`;
}
function scFindingRow(f, i) {
  return `<div style="display:flex;gap:8px;margin-bottom:6px;flex-wrap:wrap"><select id="scFT_${i}" style="padding:6px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:6px">${['Found', 'Fixed', 'Recommend'].map(o => `<option ${o === f.type ? 'selected' : ''}>${o}</option>`).join('')}</select>
    <input id="scFX_${i}" value="${scEsc(f.text || '')}" placeholder="What did you see or do?" style="flex:1;min-width:200px;padding:6px;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:6px"></div>`;
}
function scReadVisitForm() {
  const v = _scOpenVisit; const g = id => document.getElementById(id);
  v.scheduledDate = g('scVDate')?.value || '';
  v.checklist = {}; scItemsFor(v).forEach(c => { v.checklist[c.key] = { done: !!g('scC_' + c.key)?.checked, note: (g('scCN_' + c.key)?.value || '').trim() }; });
  v.findings = (v.findings || []).map((f, i) => ({ type: g('scFT_' + i)?.value || f.type, text: (g('scFX_' + i)?.value || '').trim() })).filter(f => f.text);
  v.minutesOnSite = Number(g('scVOn')?.value) || 0; v.minutesDrive = Number(g('scVDrive')?.value) || 0; v.materialsCost = Number(g('scVMat')?.value) || 0; v.tech = (g('scVTech')?.value || '').trim();
}
function scAddFinding() { scReadVisitForm(); _scOpenVisit.findings.push({ type: 'Found', text: ' ' }); scRender(); }
window.scAddFinding = scAddFinding;
function scAddPhotos(input) {
  scReadVisitForm();
  const files = Array.from(input.files || []);
  Promise.all(files.map(f => new Promise(res => { const r = new FileReader(); r.onload = () => res({ name: f.name, dataUrl: r.result }); r.readAsDataURL(f); }))).then(list => { _scPending.push(...list); scRender(); });
}
window.scAddPhotos = scAddPhotos;
async function scSaveVisit(complete) {
  scReadVisitForm(); const v = _scOpenVisit;
  try {
    for (const p of _scPending) {
      const small = await compressImage(p.dataUrl, 1400, 0.8).catch(() => p.dataUrl);
      const path = `companies/${currentCompanyId}/jobs/${SC_DOC}/photos/senior-${v.id}-${Date.now()}-${(p.name || 'photo').replace(/[^a-z0-9.\-_]/gi, '_')}`;
      const url = await uploadToStorage(path, dataUrlToBlob(small));
      v.photos = (v.photos || []).concat([{ url, name: p.name || 'photo', at: Date.now() }]);
    }
    _scPending = [];
    const data = { scheduledDate: v.scheduledDate, checklist: v.checklist, findings: v.findings, photos: v.photos || [], minutesOnSite: v.minutesOnSite, minutesDrive: v.minutesDrive, materialsCost: v.materialsCost, tech: v.tech, updatedAt: Date.now() };
    if (complete) { data.status = 'Done'; data.completedAt = v.completedAt || Date.now(); }
    await scColl('visits').doc(v.id).update(data);
    Object.assign(v, data);
    if (complete) {
      const sent = await scSendReport(v);
      if (sent) { await scColl('visits').doc(v.id).update({ reportSentAt: Date.now() }); v.reportSentAt = Date.now(); }
      // keep a full year of visits on the books
      const left = _scVisits.filter(x => x.memberId === v.memberId && x.status === 'Scheduled' && x.id !== v.id).length;
      const mem = _scMembers.find(x => x.id === v.memberId);
      if (left === 0 && mem && mem.status === 'Active') await scScheduleYear(v.memberId, true);
    }
    await scLoad(); _scOpenVisit = complete ? null : JSON.parse(JSON.stringify(_scVisits.find(x => x.id === v.id))); if (complete) _scTab = 'visits'; scRender();
  } catch (e) { alert('Could not save visit: ' + e.message); }
}
window.scSaveVisit = scSaveVisit;
async function scSendReport(v) {
  const m = _scMembers.find(x => x.id === v.memberId) || {};
  const to = [m.email].concat((m.family || []).filter(f => f.getsReports).map(f => f.email)).filter(Boolean);
  if (!to.length) { alert('Visit saved. No report sent: no email on file for the member or family.'); return false; }
  const done = scItemsFor(v).filter(c => (v.checklist || {})[c.key]?.done);
  const fl = t => (v.findings || []).filter(f => f.type === t);
  const sec = (t, arr) => arr.length ? `<h3 style="margin:16px 0 6px">${t}</h3><ul>${arr.map(f => `<li>${scEsc(f.text)}</li>`).join('')}</ul>` : '';
  const html = `<div style="font-family:Arial,sans-serif;max-width:640px">
    <h2 style="margin:0 0 4px">7 Pillars Senior Home Care — Visit Report</h2>
    <div style="color:#555">${scEsc(m.name)} · ${scEsc(m.address || '')} · ${new Date(v.completedAt || Date.now()).toLocaleDateString()} · ${scEsc(v.plan)} plan, visit ${v.visitNo || ''} of 4</div>
    <h3 style="margin:16px 0 6px">What we took care of</h3><ul>${done.map(c => `<li>${scEsc(c.label)}${v.checklist[c.key].note ? ' — ' + scEsc(v.checklist[c.key].note) : ''}</li>`).join('') || '<li>Visit completed</li>'}</ul>
    ${sec('What we found', fl('Found'))}${sec('What we fixed', fl('Fixed'))}${sec('What we recommend', fl('Recommend'))}
    ${(v.photos || []).length ? `<h3 style="margin:16px 0 6px">Photos</h3>${v.photos.map(p => `<img src="${scEsc(p.url)}" style="width:180px;margin:4px;border-radius:6px">`).join('')}` : ''}
    <p style="margin-top:18px;color:#555">Questions or want us to take care of a recommendation? Members get 10% off labor. Reply to this email or write letsconnect@7pillarsgroup.org.</p></div>`;
  try {
    for (const addr of to) await conFunctions.httpsCallable('sendJobspanEmail')({ to: addr, toName: m.name, subject: `Visit report — ${m.name} — 7 Pillars Senior Home Care`, bodyHtml: html, bodyText: `Visit report for ${m.name}. ${done.length} checklist items completed.`, docType: 'seniorReport', jobId: SC_DOC });
    alert(`✅ Visit complete. Report sent to ${to.join(', ')}.`); return true;
  } catch (e) { alert('Visit saved, but the report email failed: ' + e.message); return false; }
}
async function scRepairLead() {
  scReadVisitForm(); const v = _scOpenVisit; if (v.repairLeadId) { alert('A repair lead was already created for this visit.'); return; }
  const m = _scMembers.find(x => x.id === v.memberId) || {};
  const recs = (v.findings || []).filter(f => f.type === 'Recommend').map(f => '• ' + f.text).join('\n');
  try {
    const me = (conCurrentUser && conCurrentUser.email) || '';
    const ref = await coll('leads').add({ name: m.name, phone: m.phone || '', email: m.email || '', address: m.address || '', source: 'Senior Care', type: 'Homeowner', value: 0, workType: 'Senior Care repair', notes: `Senior Care member (${m.plan}) — 10% off labor.\nFrom visit ${v.visitNo} on ${new Date().toLocaleDateString()}:\n${recs}`, nextStep: 'Call to schedule the repair walkthrough', nextDue: scAddMonths(scToday(), 0), stage: 'new', stageChangedAt: Date.now(), createdMs: Date.now(), createdBy: me, updatedMs: Date.now(), updatedBy: me, activity: [{ type: 'note', note: 'Lead created from Senior Care visit', at: Date.now(), by: me }], companyId: currentCompanyId, seniorMemberId: m.id || '', seniorDiscount: 10 });
    await scColl('visits').doc(v.id).update({ repairLeadId: ref.id }); v.repairLeadId = ref.id;
    alert('🛠 Repair lead created on the Leads board (source: Senior Care, 10% off labor).'); scRender();
  } catch (e) { alert('Could not create the lead: ' + e.message); }
}
window.scRepairLead = scRepairLead;

// ── Money ───────────────────────────────────────────────
function scMoneyHtml() {
  const active = _scMembers.filter(m => m.status === 'Active');
  const ess = active.filter(m => m.plan === 'Essential').length, enh = active.filter(m => m.plan === 'Enhanced').length;
  const mrr = ess * SC_PLANS.Essential + enh * SC_PLANS.Enhanced;
  const yr = new Date().getFullYear();
  const done = _scVisits.filter(v => v.status === 'Done' && new Date(v.completedAt || 0).getFullYear() === yr);
  const cost = v => ((Number(v.minutesOnSite) || 0) + (Number(v.minutesDrive) || 0)) / 60 * SC_TECH_RATE + (Number(v.materialsCost) || 0);
  const rev = v => (SC_PLANS[v.plan] || 0) * 3; // one quarter of dues per visit
  const tCost = done.reduce((s, v) => s + cost(v), 0), tRev = done.reduce((s, v) => s + rev(v), 0);
  const leads = _scVisits.filter(v => v.repairLeadId).length;
  const noAgree = _scMembers.filter(m => m.status === 'Active' && !m.agreementSigned).length, noPay = _scMembers.filter(m => m.status === 'Active' && !m.autopay).length;
  const card = (l, v, s) => `<div class="kt-card" style="padding:12px"><div class="small muted">${l}</div><div style="font-size:1.25rem;font-weight:800">${v}</div>${s ? `<div class="small muted">${s}</div>` : ''}</div>`;
  return `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:14px">
      ${card('Monthly recurring', scMoney(mrr), `${ess} Essential · ${enh} Enhanced`)}
      ${card('Yearly run rate', scMoney(mrr * 12))}
      ${card(`Visits done ${yr}`, done.length, done.length ? 'avg ' + scMoney(tCost / done.length) + ' cost each' : '')}
      ${card('Margin on visits', done.length ? scMoney(tRev - tCost) : '—', done.length ? Math.round((tRev - tCost) / (tRev || 1) * 100) + '% of dues earned' : 'Logs minutes + supplies on each visit')}
      ${card('Repair leads from visits', leads, 'billed at 10% off labor')}
    </div>
    ${noAgree || noPay ? `<div class="kt-card" style="padding:12px;margin-bottom:12px;border-left:3px solid #f59e0b">⚠ ${noAgree ? noAgree + ' active member' + (noAgree !== 1 ? 's' : '') + ' without a signed agreement. ' : ''}${noPay ? noPay + ' without autopay set up in QuickBooks.' : ''}</div>` : ''}
    <div class="small muted">Visit cost = (minutes on site + driving) at $${SC_TECH_RATE}/hr + supplies. Dues earned per visit = 3 months of the plan. Bill the plans as recurring autopay in QuickBooks and keep this money in its own bucket.</div>`;
}
Object.assign(window, { scEditMember, scSaveMember, scScheduleYear, scOpenVisit, scSaveVisit, scAddFinding, scAddPhotos, scAddFamily, scRepairLead, scSetTab, renderSeniorCare });
