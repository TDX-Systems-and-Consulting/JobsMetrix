// ============================================================
// OPSMETRIX_V1 (Travis 12/20/26): Julia's daily driver.
// A separate, simpler app on the SAME Firebase project, login and data as
// JobsMetrix. Nothing is copied: to-dos, sub payments and vendor bills are
// read and written in JobsMetrix's own collections, so a change here shows
// in JobsMetrix instantly and the other way around.
// Screens: Today (her to-dos + daily/weekly/monthly checklist) and
// Bills to Pay (../bills.js, the same code JobsMetrix uses).
// The globals below mirror kytrac-app.js so bills.js runs unchanged.
// ============================================================
const CON_FIREBASE_CONFIG = {
  apiKey: "AIzaSyDoFC2N0rrgwO-vY8SCPb3J-jKgSLYn5BQ",
  authDomain: "kytrac-72d91.firebaseapp.com",
  projectId: "kytrac-72d91",
  storageBucket: "kytrac-72d91.firebasestorage.app",
  messagingSenderId: "1061786207687",
  appId: "1:1061786207687:web:219bce6739311f43b205e2"
};
const JTXD_COMPANY_ID = 'mtOiSAzppjVbxKdHRJBH';
const FINANCIALS_TAB_ALLOWED_EMAILS = new Set(['travis@7pillarsgroup.org', 'jason@7pillarsgroup.org']);

firebase.initializeApp(CON_FIREBASE_CONFIG);
var conDb = firebase.firestore();
var conAuth = firebase.auth();
var conFunctions = firebase.functions();
var conStorage = firebase.storage();
var conCurrentUser = null, currentCompanyId = null, currentUserRole = null, currentUserTeamData = null;
var conJobs = [], allVendors = [], allTeamMembers = [], _lastTeamMemberList = [];
let _todos = [], _todoUnsub = null, _checks = {}, _showAll = false;

// ── Same helpers as JobsMetrix ──
const esc = s => ((s == null ? '' : s)).toString().replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
function coll(name) {
  if (!currentCompanyId) throw new Error('No company loaded');
  return conDb.collection('companies').doc(currentCompanyId).collection(name);
}
function isJTXDCompany() { return currentCompanyId === JTXD_COMPANY_ID; }
function canViewFinancialsTab() {
  if (currentCompanyId && !isJTXDCompany()) return currentUserRole === 'Owner' || currentUserRole === 'Office Manager';
  return FINANCIALS_TAB_ALLOWED_EMAILS.has((conCurrentUser?.email || '').toLowerCase()) || currentUserRole === 'Office Manager';
}
function myName() { return (currentUserTeamData && currentUserTeamData.name) || (conCurrentUser && (conCurrentUser.displayName || conCurrentUser.email)) || ''; }
function jobTitle(job) {
  if (!job) return '';
  const street = String(job.address || '').split(',')[0].trim();
  const num = job.jobNumber || '';
  const name = String(job.name || '').replace(num, '').replace(/^[\s\u2014\u2013:\-\u00b7]+/, '').trim();
  const rest = street || name;
  return num ? (rest ? num + ' \u00b7 ' + rest : num) : (rest || 'Job');
}
async function uploadToStorage(path, blob) { const ref = conStorage.ref(path); await ref.put(blob); return await ref.getDownloadURL(); }
function logInvoiceActivity(jobId, eventType, notes) {
  if (!jobId) return;
  coll('jobs').doc(jobId).collection('logs').add({
    date: new Date().toISOString().split('T')[0], notes, type: eventType,
    userName: myName() || conCurrentUser?.email || 'Unknown', companyId: currentCompanyId,
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  }).catch(() => {});
}
window._notifyRouting = null;
async function loadNotifyRouting(force) {
  if (window._notifyRouting && !force) return window._notifyRouting;
  try { const d = await coll('settings').doc('notifyRouting').get(); window._notifyRouting = d.exists ? (d.data() || {}) : {}; }
  catch (e) { window._notifyRouting = window._notifyRouting || {}; }
  return window._notifyRouting;
}
function hatEmail(hat) {
  const r = window._notifyRouting || {};
  if (hat === 'pm') return r.pm || r.ops || '';
  if (hat === 'owner') return r.owner || r.ops || '';
  if (hat === 'office') return r.office || r.pm || r.ops || '';
  return r[hat] || '';
}
function hatPersonClient(hat) {
  const em = hatEmail(hat);
  const m = (allTeamMembers || []).find(x => (x.email || '').toLowerCase() === em.toLowerCase());
  return { email: em, name: (m && m.name) || em };
}
// Same rule as JobsMetrix's subAgreementGate (kytrac-app.js): no sub is paid
// without a signed agreement; grandfathered jobs allow a logged override.
async function subAgreementGate(jobId, subName, subKey) {
  let ags = [];
  try { const s = await coll('jobs').doc(jobId).collection('subAgreements').get(); ags = s.docs.map(d => ({ id: d.id, ...d.data() })); } catch (e) { return { ok: true }; }
  const norm = x => String(x || '').toLowerCase().replace(/\b(llc|inc|co|corp)\b/g, '').replace(/[^a-z0-9]/g, '');
  const signed = ags.filter(a => a.status === 'signed');
  const pending = ags.filter(a => a.status === 'pending');
  const n = norm(subName);
  const mine = a => (subKey && a.subId === subKey) || (n && norm(a.subName) && (norm(a.subName).includes(n) || n.includes(norm(a.subName))));
  if (signed.some(mine) || (signed.length && !subName)) return { ok: true };
  const job = conJobs.find(x => x.id === jobId) || {};
  const isTravis = (conCurrentUser?.email || '').toLowerCase() === 'travis@7pillarsgroup.org';
  const canOverride = isTravis || (job.subAgreementGrandfathered && currentUserRole === 'Office Manager');
  let r;
  if (pending.some(mine)) r = { ok: false, msg: `The subcontractor agreement for ${subName} was sent but isn't signed yet. Cannot pay until it's signed.` };
  else if (!signed.length) r = { ok: false, msg: `There's no signed subcontractor agreement on this job. Cannot pay ${subName || 'the subcontractor'} until one is signed (job's Subs tab in JobsMetrix).` };
  else r = { ok: false, msg: `There's no signed subcontractor agreement for ${subName} on this job. Cannot pay until he signs one.` };
  if (!canOverride) return r;
  const who = isTravis ? 'Travis' : (myName() || 'Office Manager');
  if (!confirm(r.msg + `\n\n${job.subAgreementGrandfathered ? 'This job started before the agreement rule.' : 'Only Travis can override this.'}\nOverride and pay anyway? (${who}'s override will be logged on the job.)`)) return { ok: false, msg: '', cancelled: true };
  coll('jobs').doc(jobId).collection('logs').add({ date: new Date().toISOString().split('T')[0], type: 'agreement_override', userName: who, companyId: currentCompanyId,
    notes: `Subcontractor agreement override — paid ${subName || 'crew'} without a signed agreement (approved by ${who})`, createdAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(() => {});
  return { ok: true, override: who };
}

// ── Sign in (same accounts and company lookup as JobsMetrix) ──
function opsSignIn() {
  const msg = document.getElementById('signinMsg'); msg.textContent = '';
  conAuth.signInWithPopup(new firebase.auth.GoogleAuthProvider()).catch(e => { msg.textContent = e.message; });
}
function showSignIn(text) {
  document.getElementById('app').style.display = 'none';
  document.getElementById('signin').style.display = '';
  document.getElementById('signinMsg').textContent = text || '';
}
async function resolveCompany(email) {
  let s = await conDb.collection('companies').where('ownerEmail', '==', email).limit(1).get();
  if (!s.empty) return { id: s.docs[0].id, owner: true };
  s = await conDb.collection('companies').where('memberEmails', 'array-contains', email).limit(1).get();
  if (!s.empty) return { id: s.docs[0].id, owner: false };
  return null;
}
conAuth.onAuthStateChanged(async user => {
  if (!user) { showSignIn(); return; }
  conCurrentUser = user;
  const email = (user.email || '').toLowerCase();
  // OPS_THEMES_V1: the office manager login keeps purple/pink; everyone else gets the JobsMetrix blue.
  const theme = email === 'officemanager@7pillarsgroup.org' ? 'purple' : 'blue';
  if (theme === 'blue') document.documentElement.setAttribute('data-ops-theme', 'blue'); else document.documentElement.removeAttribute('data-ops-theme');
  try { localStorage.setItem('opsTheme', theme); } catch (e) {}
  try {
    try { await conFunctions.httpsCallable('syncMyClaims')(); await user.getIdToken(true); } catch (e) {}
    const co = await resolveCompany(email);
    if (!co) { await conAuth.signOut(); showSignIn(`${email} isn't on a JobsMetrix team.`); return; }
    currentCompanyId = co.id;
    const team = await coll('settings').doc('team').get();
    const data = team.exists ? team.data() : {};
    const members = data.members && typeof data.members === 'object' ? data.members : data;
    allTeamMembers = Object.values(members || {}).filter(m => m && typeof m === 'object' && (m.email || m.role));
    _lastTeamMemberList = allTeamMembers;
    currentUserTeamData = members[email.replace(/\./g, '_')] || null;
    currentUserRole = co.owner ? 'Owner' : (currentUserTeamData && currentUserTeamData.role) || '';
    if (!canViewFinancialsTab()) { await conAuth.signOut(); showSignIn('OpsMetrix is for the office manager and owners.'); return; }
    await loadNotifyRouting();
    document.getElementById('who').innerHTML = `${esc(myName())}<br><span style="font-size:.7rem">${esc(currentUserRole)} · <a href="#" onclick="conAuth.signOut();return false">Sign out</a></span>`;
    document.getElementById('signin').style.display = 'none';
    document.getElementById('app').style.display = '';
    startData();
  } catch (e) { showSignIn('Could not load: ' + e.message); }
});

// ── Live data from JobsMetrix ──
function startData() {
  coll('jobs').onSnapshot(s => { conJobs = s.docs.filter(d => !d.id.startsWith('_')).map(d => ({ id: d.id, ...d.data() })); renderToday(); }, () => {});
  coll('vendors').orderBy('name').onSnapshot(s => { allVendors = s.docs.map(d => ({ id: d.id, ...d.data() })); window._vendorsLive = true; }, () => {});
  if (_todoUnsub) _todoUnsub();
  _todoUnsub = coll('todos').where('done', '==', false).onSnapshot(s => { _todos = s.docs.map(d => ({ id: d.id, ...d.data() })); renderToday(); }, () => {});
  loadChecks().then(renderToday);
}

// ── Tabs ──
function opsTab(key, btn) {
  document.querySelectorAll('nav .kt-nav-item').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  document.getElementById('ktPageToday').style.display = key === 'today' ? '' : 'none';
  document.getElementById('ktPageBills').style.display = key === 'bills' ? '' : 'none';
  document.getElementById('ktPageJobMoney').style.display = key === 'jobmoney' ? '' : 'none';
  if (key === 'jobmoney' && typeof renderJobMoney === 'function') renderJobMoney();
  if (key === 'bills' && typeof renderBillsToPay === 'function') renderBillsToPay();
  if (key === 'today') renderToday();
}
// bills.js looks for a menu item whose onclick names 'bills' for its badge.

// ── Checklist (from the Office Manager manual) ──
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAILY = [
  ['mail', 'Check officemanager@ email: payment notices, receipt alerts, customer emails'],
  ['money', 'Work the money to-dos first: bucket transfers, pay a sub, invoice follow-ups'],
  ['qc', 'Check the Quick Capture inbox in JobsMetrix for anything that needs a job'],
  ['deposit', 'Match yesterday\'s QuickBooks deposit to the invoices inside it'],
  ['buckets', 'Bucket transfers done for every payment that came in'],
  ['receipts', 'Review new receipts and log them to the right job'],
  ['leads', 'Work the Leads list'],
  ['logs', 'Before you leave: chase any job with no daily log yesterday'],
  ['cos', 'Before you leave: approved change orders have their invoice emailed'],
  ['vbills', 'Before you leave: every vendor invoice that came in today is entered as a vendor bill'],
];
const WEEKLY = [
  [1, 'bankfeed', 'Categorize last week\'s QuickBooks bank feed'],
  [1, 'billscheck', 'Bills to Pay check: compare "Pay now" with Regular Checking, tell Travis if short'],
  [3, 'overdue', 'Check the Invoicing page for Overdue and follow up'],
  [4, 'scorecard', 'Fill in the L10 Scorecard numbers'],
  [5, 'pl', 'Build the weekly P&L for Jason and Travis'],
  [5, 'jasonpay', 'Jason\'s weekly pay'],
];
function monthlyItems(d) {
  const day = d.getDate(), out = [];
  if (day <= 7) out.push(['close', 'Month-end close for last month (manual checklist)'], ['stmts', 'Download Bluevine statements for every account']);
  if (day <= 5) out.push(['lease', 'Pay the office lease ($2,000) from Overhead']);
  if (day >= 11 && day <= 13) out.push(['pay13', 'Julia\'s pay on the 13th']);
  if (day >= 23 && day <= 25) out.push(['pay25', 'Julia\'s pay on the 25th']);
  return out;
}
const ymd = d => d.toISOString().split('T')[0];
function periodKeys() {
  const d = new Date(), mon = new Date(d); mon.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return { day: 'd-' + ymd(d), week: 'w-' + ymd(mon), month: 'm-' + ymd(d).slice(0, 7) };
}
function checksRef(key) {
  const k = (conCurrentUser.email || '').toLowerCase().replace(/\./g, '_').replace('@', '_at_');
  return coll('userReadState').doc(k).collection('opsChecklist').doc(key);
}
async function loadChecks() {
  const p = periodKeys(); _checks = {};
  await Promise.all(Object.values(p).map(async key => {
    try { const s = await checksRef(key).get(); _checks[key] = (s.exists && s.data().items) || {}; } catch (e) { _checks[key] = {}; }
  }));
}
async function toggleCheck(key, id, on) {
  _checks[key] = _checks[key] || {};
  _checks[key][id] = on;
  renderToday();
  try { await checksRef(key).set({ items: { [id]: on }, updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }); }
  catch (e) { alert('Could not save the checkmark: ' + e.message); }
}

// ── To-dos (the same to-dos as JobsMetrix) ──
function isMine(t) {
  const me = (conCurrentUser?.email || '').toLowerCase();
  const a = (t.assignee || '').toLowerCase();
  if (a) return a === me;
  return t.hat === 'office' && hatEmail('office').toLowerCase() === me;
}
function toggleTodo(id, done) {
  coll('todos').doc(id).update({ done, completedAt: done ? firebase.firestore.FieldValue.serverTimestamp() : null, completedBy: done ? (conCurrentUser?.email || '') : '' })
    .catch(e => alert('Error: ' + e.message));
}
async function addTodo() {
  const txt = document.getElementById('newTodo').value.trim(); if (!txt) return;
  const to = document.getElementById('newTodoTo').value;
  const due = document.getElementById('newTodoDue').value || '';
  const m = allTeamMembers.find(x => (x.email || '').toLowerCase() === to.toLowerCase());
  await coll('todos').add({ text: txt, dueDate: due, priority: 'normal', assignee: to, assigneeName: (m && m.name) || to, done: false,
    createdAt: firebase.firestore.FieldValue.serverTimestamp(), createdBy: conCurrentUser.email, createdByName: myName(), source: 'opsmetrix' });
  document.getElementById('newTodo').value = '';
}

function renderToday() {
  const page = document.getElementById('ktPageToday'); if (!page || !currentCompanyId) return;
  const keep = { t: document.getElementById('newTodo')?.value || '', d: document.getElementById('newTodoDue')?.value || '', to: document.getElementById('newTodoTo')?.value || '', focus: document.activeElement?.id === 'newTodo' };
  const now = new Date(), today = ymd(now), p = periodKeys();
  const list = _todos.filter(t => _showAll || isMine(t));
  const jobName = id => { const j = conJobs.find(x => x.id === id); return j ? jobTitle(j) : ''; };
  const urgent = t => t.urgent || (t.priority === 'high' && (!t.dueDate || t.dueDate <= today));
  const sorted = list.slice().sort((a, b) => (urgent(b) - urgent(a)) || String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999')));
  const groups = [
    ['🔥 Do first', sorted.filter(urgent)],
    ['📅 Due today or earlier', sorted.filter(t => !urgent(t) && t.dueDate && t.dueDate <= today)],
    ['🗂️ Everything else', sorted.filter(t => !urgent(t) && !(t.dueDate && t.dueDate <= today))],
  ];
  const todoRow = t => `<div class="todo${urgent(t) ? ' urgent' : ''}">
      <input type="checkbox" onchange="toggleTodo('${t.id}', this.checked)" title="Mark done">
      <div style="flex:1;min-width:0">
        <div class="t">${esc(t.text || '')}${t.dueDate ? `<span class="pill">${t.dueDate < today ? 'overdue ' : ''}${esc(t.dueDate)}</span>` : ''}</div>
        ${Array.isArray(t.details) && t.details.length ? `<div class="d">${t.details.map(l => esc(l)).join('<br>')}</div>` : ''}
        ${t.jobId && jobName(t.jobId) && !(t.text || '').includes(jobName(t.jobId)) ? `<div class="d" style="color:var(--amber)">${esc(jobName(t.jobId))}</div>` : ''}
        ${_showAll && t.assigneeName ? `<div class="d">→ ${esc(t.assigneeName)}</div>` : ''}
      </div></div>`;
  const chk = (key, id, label) => { const on = !!(_checks[key] || {})[id];
    return `<label class="chk${on ? ' done' : ''}"><input type="checkbox" ${on ? 'checked' : ''} onchange="toggleCheck('${key}','${id}',this.checked)"><span>${esc(label)}</span></label>`; };
  const dow = now.getDay();
  const weekly = WEEKLY.filter(w => w[0] <= Math.max(dow, 1) || dow === 0 || dow === 6);
  const monthly = monthlyItems(now);
  const doneDaily = DAILY.filter(([id]) => (_checks[p.day] || {})[id]).length;
  const others = allTeamMembers.filter(m => m.email).map(m => `<option value="${esc(m.email)}"${(m.email || '').toLowerCase() === (conCurrentUser.email || '').toLowerCase() ? ' selected' : ''}>${esc(m.name || m.email)}</option>`).join('');
  page.innerHTML = `
    <div style="max-width:1200px;margin:0 auto">
      <div style="font-size:1.4rem;font-weight:900;margin:6px 0 2px">Good ${now.getHours() < 12 ? 'morning' : now.getHours() < 17 ? 'afternoon' : 'evening'}, ${esc((myName() || '').split(' ')[0])}</div>
      <div class="muted small" style="margin-bottom:14px">${now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })} · ${list.length} open to-do${list.length === 1 ? '' : 's'}</div>
      <div class="grid2">
        <div>
          <div class="kt-card" style="margin-bottom:14px">
            <div class="kt-card-head"><h3>✅ My to-dos</h3>
              <label class="small muted" style="display:flex;gap:6px;align-items:center"><input type="checkbox" ${_showAll ? 'checked' : ''} onchange="_showAll=this.checked;renderToday()"> Show everyone's</label></div>
            <div style="padding:6px 16px 12px;display:flex;gap:8px;flex-wrap:wrap">
              <input id="newTodo" class="field" style="flex:1 1 220px" placeholder="Add a to-do…" onkeydown="if(event.key==='Enter')addTodo()">
              <input id="newTodoDue" type="date" class="field" style="flex:0 0 150px">
              <select id="newTodoTo" class="field" style="flex:0 0 160px">${others}</select>
              <button class="btn-amber" style="padding:9px 16px" onclick="addTodo()">Add</button>
            </div>
            ${list.length ? groups.filter(g => g[1].length).map(([title, rs]) => `<div style="padding:8px 16px 2px;font-size:.75rem;font-weight:800;color:var(--muted);text-transform:uppercase;letter-spacing:.06em">${title} · ${rs.length}</div>${rs.map(todoRow).join('')}`).join('')
              : '<div style="padding:20px 16px" class="muted">All caught up. 🎉</div>'}
          </div>
        </div>
        <div>
          <div class="kt-card" style="margin-bottom:14px">
            <div class="kt-card-head"><h3>☀️ Daily rhythm</h3><span class="small muted">${doneDaily} of ${DAILY.length}</span></div>
            <div style="padding-bottom:8px">${DAILY.map(([id, l]) => chk(p.day, id, l)).join('')}</div>
          </div>
          <div class="kt-card" style="margin-bottom:14px">
            <div class="kt-card-head"><h3>🗓️ This week</h3></div>
            <div style="padding-bottom:8px">${weekly.map(([d, id, l]) => chk(p.week, id, DOW[d] + ': ' + l)).join('')}</div>
          </div>
          ${monthly.length ? `<div class="kt-card" style="margin-bottom:14px"><div class="kt-card-head"><h3>📆 This month</h3></div>
            <div style="padding-bottom:8px">${monthly.map(([id, l]) => chk(p.month, id, l)).join('')}</div></div>` : ''}
        </div>
      </div>
    </div>`;
  const nt = document.getElementById('newTodo'); if (nt) { nt.value = keep.t; if (keep.focus) nt.focus(); }
  if (keep.d) document.getElementById('newTodoDue').value = keep.d;
  if (keep.to) document.getElementById('newTodoTo').value = keep.to;
}
