// ============================================================
// MAINT_V1 (Travis 12/15/26): Maintenance section.
// Nobody goes to a property without something signed. Three kinds of paper:
//   project -> Proposal (Leads/Jobs, unchanged)
//   one service call -> Service Call Authorization (customer e-signs before we go)
//   repeat client -> Master Service Agreement (signed once a year; each call = work order)
// Terms: $100/hr per tech, 2-hr minimum, materials at cost + 20%, stop and call before $500,
// emergency (water leak etc.) = stop the damage first, then call.
// Server side: functions/maint.js (maintNewServiceCall, maintNewMsa, svcDocGet, svcDocSign).
// MSAs live at companies/{cid}/jobs/_maint/msas. Service calls are real jobs (type Repair/Service,
// job.serviceCall set): Submitted until signed, To Be Scheduled once signed or covered by an MSA.
// ============================================================
const MT_TERMS = { rate: 100, minHours: 2, markup: 20, limit: 500 };
let _mtTab = 'calls', _mtMsas = [], _mtForm = null, _mtResult = null, _mtPrefill = null;
const mtEsc = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])));
const mtFns = () => ((typeof conFunctions !== 'undefined' && conFunctions) || firebase.functions());
const mtToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });

async function renderMaintenance() {
  const page = document.getElementById('ktPageMaint'); if (!page) return;
  page.innerHTML = '<div class="small muted" style="padding:20px">Loading Maintenance…</div>';
  try {
    const s = await coll('jobs').doc('_maint').collection('msas').get();
    _mtMsas = s.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.client || '').localeCompare(b.client || ''));
  } catch (e) { page.innerHTML = `<div style="padding:20px;color:#ef5350">Could not load Maintenance: ${mtEsc(e.message)}</div>`; return; }
  mtRender();
}
window.renderMaintenance = renderMaintenance;

function mtRender() {
  const page = document.getElementById('ktPageMaint'); if (!page) return;
  const calls = mtCalls();
  const waiting = calls.filter(j => j.status === 'Submitted').length;
  const active = _mtMsas.filter(m => m.status === 'signed' && (m.endDate || '') >= mtToday()).length;
  page.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:10px">
      <div><div style="font-size:1.25rem;font-weight:800">🔧 Maintenance</div>
        <div class="small muted">Service calls and repeat-client agreements · ${calls.length} service call${calls.length !== 1 ? 's' : ''}${waiting ? ' · ' + waiting + ' waiting on a signature' : ''} · ${active} active agreement${active !== 1 ? 's' : ''}</div></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn-amber" onclick="mtOpenForm('call')">+ New Service Call</button><button class="btn" onclick="mtOpenForm('msa')">+ New Service Agreement</button></div>
    </div>
    <div class="small" style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:12px;line-height:1.6">
      <b>Terms on every service call:</b> $${MT_TERMS.rate}/hr per tech, ${MT_TERMS.minHours}-hour minimum · materials at cost + ${MT_TERMS.markup}% ·
      <b>stop and call the customer before the bill passes $${MT_TERMS.limit}</b> · <span style="color:#ef5350;font-weight:700">emergency</span> (water leak, sewage, gas smell, no heat, electrical hazard): stop the damage first, then call.
      <div class="muted" style="margin-top:4px">Nobody goes out until the customer has signed a Service Call Authorization, or has a signed Service Agreement.</div>
    </div>
    ${_mtResult ? mtResultHtml() : ''}
    ${_mtForm ? mtFormHtml() : ''}
    <div style="display:flex;gap:6px;margin:12px 0;flex-wrap:wrap">${[['calls', '🔧 Service Calls'], ['msas', '📄 Service Agreements']].map(([k, l]) => `<button class="${_mtTab === k ? 'btn-amber' : 'btn'}" style="padding:6px 14px" onclick="mtSetTab('${k}')">${l}</button>`).join('')}</div>
    <div>${_mtTab === 'msas' ? mtMsasHtml() : mtCallsHtml(calls)}</div>`;
}
function mtSetTab(t) { _mtTab = t; mtRender(); }
window.mtSetTab = mtSetTab;

function mtCalls() {
  return (typeof conJobs !== 'undefined' ? conJobs : []).filter(j => j.serviceCall && !j.archived)
    .sort((a, b) => ((b.createdAt && b.createdAt.seconds) || 0) - ((a.createdAt && a.createdAt.seconds) || 0));
}
function mtStage(j) {
  if (j.status === 'Submitted') return ['✍️', 'Waiting on signature', '#f59e0b'];
  if (['To Be Scheduled', 'Permitting'].includes(j.status)) return ['📅', 'Ready to schedule', '#0d9488'];
  if (['Scheduled', 'In Progress', 'Customer Inspection', 'Inspection Pending'].includes(j.status)) return ['🛠', j.status, '#3b82f6'];
  if (j.status === 'Closed Lost') return ['✖', 'Cancelled', '#6b7280'];
  return ['✅', j.status || 'Done', '#7c3aed'];
}
function mtCallsHtml(calls) {
  if (!calls.length) return '<div class="small muted" style="padding:16px">No service calls yet. Tap <b>+ New Service Call</b> when a customer calls with a repair.</div>';
  return calls.map(j => {
    const sc = j.serviceCall || {}; const [icon, label, color] = mtStage(j);
    const kind = sc.kind === 'work_order' ? `Work order under ${mtEsc(sc.msaClient || 'service agreement')}` : 'Service Call Authorization';
    return `<div style="border:1px solid var(--line);border-left:4px solid ${color};border-radius:10px;padding:12px;margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <div style="font-weight:700">${sc.emergency ? '<span style="color:#ef5350">🚨 EMERGENCY</span> · ' : ''}${mtEsc(j.client || j.name)} <span class="small muted">${mtEsc(j.jobNumber || '')}</span></div>
        <div class="small" style="color:${color};font-weight:700">${icon} ${mtEsc(label)}</div>
      </div>
      <div class="small muted">${mtEsc(j.address || '')}${j.phone ? ' · ' + mtEsc(j.phone) : ''} · ${kind}</div>
      <div style="margin-top:6px">${mtEsc(sc.problem || '')}</div>
      <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
        <button class="btn" onclick="openJobDetail('${j.id}')">Open job</button>
        ${j.status === 'Submitted' && sc.signLink ? `<button class="btn" onclick="mtCopy('${mtEsc(sc.signLink)}', this)">📋 Copy signing link</button>${j.phone ? `<a class="btn" style="text-decoration:none" href="sms:${mtEsc(j.phone.replace(/[^\d+]/g, ''))}?&body=${encodeURIComponent('Please sign this before we come out: ' + sc.signLink)}">💬 Text it</a>` : ''}` : ''}
      </div></div>`;
  }).join('');
}
function mtMsasHtml() {
  if (!_mtMsas.length) return '<div class="small muted" style="padding:16px">No service agreements yet. Repeat clients (rentals, property managers, churches) sign one a year, then every call is just a work order.</div>';
  const t = mtToday();
  return _mtMsas.map(m => {
    const live = m.status === 'signed' && (m.endDate || '') >= t;
    const days = m.endDate ? Math.round((new Date(m.endDate + 'T12:00:00') - new Date(t + 'T12:00:00')) / 864e5) : null;
    const st = m.status === 'sent' ? ['✍️ Waiting on signature', '#f59e0b'] : live ? [days != null && days <= 30 ? `⚠️ Renew soon (${days} days left)` : `✅ Active through ${m.endDate}`, days != null && days <= 30 ? '#f59e0b' : '#16a34a'] : ['Expired', '#6b7280'];
    const calls = mtCalls().filter(j => j.serviceCall && j.serviceCall.msaId === m.id).length;
    return `<div style="border:1px solid var(--line);border-left:4px solid ${st[1]};border-radius:10px;padding:12px;margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><div style="font-weight:700">${mtEsc(m.client)}</div><div class="small" style="color:${st[1]};font-weight:700">${st[0]}</div></div>
      <div class="small muted">${[m.email, m.phone].filter(Boolean).map(mtEsc).join(' · ')}${calls ? ' · ' + calls + ' work order' + (calls !== 1 ? 's' : '') : ''}</div>
      <div class="small" style="margin-top:6px">${(m.properties || []).length ? 'Covers: ' + m.properties.map(mtEsc).join(' · ') : 'Covers any property they own or manage'}</div>
      <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
        ${live ? `<button class="btn" onclick="mtOpenForm('call', {name:'${mtEsc(m.client).replace(/'/g, '&#39;')}', email:'${mtEsc(m.email)}', phone:'${mtEsc(m.phone)}'})">🔧 New work order</button>` : ''}
        ${m.status === 'sent' && m.signLink ? `<button class="btn" onclick="mtCopy('${mtEsc(m.signLink)}', this)">📋 Copy signing link</button>${m.phone ? `<a class="btn" style="text-decoration:none" href="sms:${mtEsc(String(m.phone).replace(/[^\d+]/g, ''))}?&body=${encodeURIComponent('Here is our service agreement to sign: ' + m.signLink)}">💬 Text it</a>` : ''}` : ''}
        ${!live && m.status === 'signed' ? `<button class="btn" onclick="mtOpenForm('msa', {client:'${mtEsc(m.client).replace(/'/g, '&#39;')}', email:'${mtEsc(m.email)}', phone:'${mtEsc(m.phone)}', properties:${mtEsc(JSON.stringify(m.properties || []))}})">🔁 Renew</button>` : ''}
      </div></div>`;
  }).join('');
}

function mtOpenForm(kind, prefill) { _mtForm = kind; _mtPrefill = prefill || null; _mtResult = null; mtRender(); window.scrollTo && window.scrollTo(0, 0); }
window.mtOpenForm = mtOpenForm;
function mtCloseForm() { _mtForm = null; _mtPrefill = null; mtRender(); }
window.mtCloseForm = mtCloseForm;
const mtIn = (id, ph, val, type) => `<input id="${id}" type="${type || 'text'}" placeholder="${ph}" value="${mtEsc(val || '')}" style="width:100%;padding:9px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit">`;
function mtFormHtml() {
  const p = _mtPrefill || {};
  if (_mtForm === 'msa') return `<div style="border:1px solid #d97706;border-radius:12px;padding:14px;margin-bottom:12px">
    <div style="font-weight:800;margin-bottom:4px">📄 New Master Service Agreement</div>
    <div class="small muted" style="margin-bottom:10px">For repeat clients. They sign once; it lasts a year. Every call after that is a work order with no new signature.</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px">${mtIn('mtMsaClient', 'Client name (person or company)', p.client)}${mtIn('mtMsaEmail', 'Email (the signing link goes here)', p.email, 'email')}${mtIn('mtMsaPhone', 'Phone', p.phone, 'tel')}</div>
    <textarea id="mtMsaProps" placeholder="Covered properties, one address per line (leave blank to cover every property they own or manage)" style="width:100%;margin-top:8px;min-height:80px;padding:9px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit">${mtEsc((p.properties || []).join('\n'))}</textarea>
    <div class="small muted" style="margin-top:6px">Have your attorney review the agreement wording before you rely on it.</div>
    <div style="display:flex;gap:8px;margin-top:10px"><button class="btn-amber" id="mtGo" onclick="mtSubmitMsa()">Create and send for signature</button><button class="btn" onclick="mtCloseForm()">Cancel</button></div></div>`;
  return `<div style="border:1px solid #d97706;border-radius:12px;padding:14px;margin-bottom:12px">
    <div style="font-weight:800;margin-bottom:4px">🔧 New Service Call</div>
    <div class="small muted" style="margin-bottom:10px">If the customer has a signed Service Agreement, this becomes a work order and goes straight to Operations. If not, they get a one-page Service Call Authorization to sign on their phone first.</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px">${mtIn('mtCName', 'Customer name', p.name)}${mtIn('mtCPhone', 'Phone', p.phone, 'tel')}${mtIn('mtCEmail', 'Email (the signing link goes here)', p.email, 'email')}${mtIn('mtCAddr', 'Property address', p.address)}</div>
    <textarea id="mtProblem" placeholder="What's the problem? (e.g. kitchen sink leaking under the cabinet)" style="width:100%;margin-top:8px;min-height:70px;padding:9px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit">${mtEsc(p.problem || '')}</textarea>
    <label class="small" style="display:flex;gap:8px;align-items:center;margin-top:8px;color:#ef5350;font-weight:700"><input type="checkbox" id="mtEmerg" ${p.emergency ? 'checked' : ''}> 🚨 Emergency (water leak, sewage, gas smell, no heat, electrical hazard)</label>
    <div style="display:flex;gap:8px;margin-top:10px"><button class="btn-amber" id="mtGo" onclick="mtSubmitCall()">Create service call</button><button class="btn" onclick="mtCloseForm()">Cancel</button></div></div>`;
}
const mtVal = id => (document.getElementById(id)?.value || '').trim();
async function mtSubmitCall() {
  const customer = { name: mtVal('mtCName'), phone: mtVal('mtCPhone'), email: mtVal('mtCEmail'), address: mtVal('mtCAddr') };
  const problem = mtVal('mtProblem'); const emergency = !!document.getElementById('mtEmerg')?.checked;
  if (!customer.name) { alert('Add the customer name.'); return; }
  if (!problem) { alert("Describe the problem."); return; }
  if (!customer.email && !customer.phone) { alert('Add an email or phone so the customer can get the signing link.'); return; }
  const go = document.getElementById('mtGo'); go.disabled = true; go.textContent = 'Creating…';
  try {
    const r = (await mtFns().httpsCallable('maintNewServiceCall')({ customer, problem, emergency })).data;
    _mtResult = { type: 'call', ...r, customer, emergency }; _mtForm = null; _mtTab = 'calls';
    if (_mtPrefill && _mtPrefill.captureId) await mtMarkCapture(_mtPrefill.captureId, r);
    _mtPrefill = null; mtRender();
  } catch (e) { alert('Could not create the service call: ' + e.message); go.disabled = false; go.textContent = 'Create service call'; }
}
window.mtSubmitCall = mtSubmitCall;
async function mtSubmitMsa() {
  const client = mtVal('mtMsaClient'), email = mtVal('mtMsaEmail'), phone = mtVal('mtMsaPhone');
  const properties = mtVal('mtMsaProps').split('\n').map(s => s.trim()).filter(Boolean);
  if (!client) { alert('Add the client name.'); return; }
  if (!email && !phone) { alert('Add an email or phone so the client can get the signing link.'); return; }
  const go = document.getElementById('mtGo'); go.disabled = true; go.textContent = 'Creating…';
  try {
    const r = (await mtFns().httpsCallable('maintNewMsa')({ client, email, phone, properties })).data;
    _mtResult = { type: 'msa', ...r, client, phone, email }; _mtForm = null; _mtPrefill = null; _mtTab = 'msas';
    await renderMaintenance();
  } catch (e) { alert('Could not create the agreement: ' + e.message); go.disabled = false; go.textContent = 'Create and send for signature'; }
}
window.mtSubmitMsa = mtSubmitMsa;
function mtResultHtml() {
  const r = _mtResult; const phone = String((r.customer && r.customer.phone) || r.phone || '').replace(/[^\d+]/g, '');
  let body;
  if (r.type === 'call' && r.kind === 'work_order') body = `✅ <b>Work order ${mtEsc(r.jobNumber)}</b> created under <b>${mtEsc(r.msaClient)}</b>'s Service Agreement. No signature needed: it's in Operations, ready to schedule${r.emergency ? ' (marked EMERGENCY, high-priority to-do added)' : ''}.${r.emailed ? ' The customer got an email confirmation.' : ''}`;
  else body = `✅ <b>${r.type === 'msa' ? 'Service Agreement' : 'Service call ' + mtEsc(r.jobNumber)}</b> created. ${r.emailed ? 'The signing link was emailed.' : 'No email went out, so send the link yourself.'} ${r.type === 'msa' ? 'Once they sign, their calls go straight to scheduling.' : 'It stays in Sales until they sign, then moves to Operations on its own.'}
    <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap"><button class="btn" onclick="mtCopy('${mtEsc(r.link)}', this)">📋 Copy signing link</button>${phone ? `<a class="btn" style="text-decoration:none" href="sms:${mtEsc(phone)}?&body=${encodeURIComponent((r.type === 'msa' ? 'Here is our service agreement to sign: ' : 'Please sign this before we come out: ') + r.link)}">💬 Text it</a>` : ''}</div>`;
  return `<div style="border:1px solid #16a34a;border-radius:12px;padding:12px;margin-bottom:12px">${body}<div style="text-align:right"><button class="btn" style="padding:4px 10px;margin-top:6px" onclick="_mtResult=null;mtRender()">Dismiss</button></div></div>`;
}
async function mtCopy(text, btn) {
  try { await navigator.clipboard.writeText(text); if (btn) { const t = btn.textContent; btn.textContent = '✅ Copied'; setTimeout(() => { btn.textContent = t; }, 1500); } }
  catch (e) { prompt('Copy this link:', text); }
}
window.mtCopy = mtCopy;
window.mtRender = mtRender;

// Quick Capture hand-off: "🔧 Make it a service call" on a parked capture opens this form prefilled.
function mtFromCapture(capId) {
  const c = (typeof _qcItems !== 'undefined' ? _qcItems : []).find(x => x.id === capId); if (!c) return;
  const ai = c.ai || {}; const k = (ai.contact || {});
  _mtTab = 'calls';
  const prefill = { name: k.name || c.leadName || '', phone: k.phone || '', email: k.email || '', address: k.address || '', problem: ai.summary || c.transcript || '', emergency: /leak|flood|burst|sewage|gas smell|no heat|sparking|electrical fire/i.test((ai.summary || '') + ' ' + (c.transcript || '')), captureId: capId };
  const btn = document.querySelector('.kt-nav-item[onclick*="\'maint\'"]');
  if (typeof ktNav === 'function') ktNav('maint', btn);
  setTimeout(() => mtOpenForm('call', prefill), 400);
}
window.mtFromCapture = mtFromCapture;
async function mtMarkCapture(capId, r) {
  // File the capture to the new service-call job: its note, photos and to-dos land on the job.
  try { await mtFns().httpsCallable('quickCaptureFile')({ captureId: capId, jobId: r.jobId }); }
  catch (e) { console.warn('capture filing failed', e.message); }
}
