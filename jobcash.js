// ============================================================
// JOB_REGISTER_V1 (Travis 12/20/26): a check register for every job.
// "If we get $20,000 from Hilgard, $32,000 from Mayapple and $2,500 from
// Droste, how does Julia know which job actually has money?"
// Regular Checking is one pile of money. This splits it back out by job:
//   + every customer payment on the job
//   - the buckets' share of each payment (from the bucket-transfer to-dos)
//   - every sub payment, vendor bill payment and receipt on the job
//   = what that job still has sitting in Regular Checking.
// Then it subtracts what the job still owes (unpaid subs and vendor bills)
// so she can see which jobs can pay their own bills and which are short.
// Same start date and opening balances as Travis's Cash card
// (settings/ownerCash), so both screens agree.
// Used by OpsMetrix; safe to load in JobsMetrix later (needs coll/conJobs).
// ============================================================
(function () {
  const START_DEFAULT = '2026-11-20';
  let _data = null, _sel = '', _loading = false;
  const e = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
  const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const money = v => (r2(v) < 0 ? '-$' : '$') + Math.abs(r2(v)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const day = v => !v ? '' : typeof v === 'string' ? v.slice(0, 10) : v.toDate ? v.toDate().toISOString().slice(0, 10) : '';
  const name = j => (typeof jobTitle === 'function' ? jobTitle(j) : (j.address || j.name || 'Job'));
  const short = j => String(j.address || j.name || 'Job').split(',')[0];

  async function jobRegister(job, start, opening, vendors, bucketTodos) {
    const ref = coll('jobs').doc(job.id);
    const [inv, cos, exp, pays, rcpt] = await Promise.all(['invoices', 'changeorders', 'expenses', 'subcontractorPayments', 'receipts']
      .map(c => ref.collection(c).get().catch(err => { if (String(err.code || err.message).includes('permission')) _data && (_data.blocked = true); return null; })));
    const lines = [];
    const add = (date, kind, label, amt) => { if (Math.abs(amt) >= 0.005 && date && date >= start) lines.push({ date, kind, label, amt: r2(amt) }); };
    let comingIn = 0;
    if (inv) inv.forEach(d => {
      const x = d.data(), paid = Number(x.amtPaid) || 0;
      add(day(x.paidDate), 'in', `Payment · invoice ${x.number || ''}`, paid);
      if (x.status && x.status !== 'Draft' && x.status !== 'Paid') comingIn += Math.max(0, (Number(x.total) || 0) - paid);
    });
    if (cos) cos.forEach(d => { const c = d.data(); if (!c.invoiceId) add(day(c.paidDate), 'in', `Payment · change order ${c.number || c.title || ''}`, Number(c.amtPaid) || 0); });
    bucketTodos.filter(t => t.jobId === job.id).forEach(t => add(day(t.createdAt), 'bucket', `To bucket accounts${t.done ? '' : ' (not moved yet)'}`, -(Number(t.bucketMoveTotal) || 0)));
    const logged = new Set();
    if (exp) exp.forEach(d => { const x = d.data(); if (x.receiptId) logged.add(x.receiptId); add(day(x.date) || day(x.createdAt), 'out', `Materials · ${x.vendor || x.store || x.desc || 'purchase'}`, -(Number(x.amount) || 0)); });
    if (rcpt) rcpt.forEach(d => { const r = d.data(); if (logged.has(d.id) || r.expenseId) return; add(day(r.date) || day(r.createdAt), 'out', `Receipt · ${r.store || r.vendor || r.purpose || ''}`, -(Number(r.amount) || 0)); });
    let owedSubs = 0, owedBills = 0;
    const owedList = [];
    if (pays) pays.forEach(d => {
      const p = d.data(), a = Number(p.amount) || 0;
      if (p.status === 'Paid') add(day(p.date) || day(p.paidDate) || day(p.updatedAt), 'out', `Sub · ${p.subName || 'subcontractor'}${p.paidFrom ? ' (from ' + p.paidFrom + ')' : ''}`, -a);
      else if (a > 0) { owedSubs += a; owedList.push({ who: p.subName || 'Subcontractor', what: p.desc || 'sub payment', amt: a }); }
    });
    await Promise.all(vendors.map(v => coll('vendors').doc(v.id).collection('bills').where('jobId', '==', job.id).get().then(s => s.forEach(d => {
      const b = d.data(), paid = Number(b.amtPaid) || 0;
      if (Array.isArray(b.payments) && b.payments.length) {
        let listed = 0;
        b.payments.forEach(p => { listed += Number(p.amount) || 0; add(p.date, 'out', `Vendor · ${v.name} · ${b.desc || ''}`, -(Number(p.amount) || 0)); });
        if (paid - listed > 0.01) add(day(b.billDate) || day(b.createdAt), 'out', `Vendor · ${v.name} · ${b.desc || ''} (earlier payments)`, -(paid - listed));
      } else if (paid > 0) add(day(b.billDate) || day(b.createdAt), 'out', `Vendor · ${v.name} · ${b.desc || ''}`, -paid);
      const owed = (Number(b.amount) || 0) - paid;
      if (b.status !== 'Paid' && owed > 0.01) { owedBills += owed; owedList.push({ who: v.name, what: b.desc || 'vendor bill', amt: owed, due: b.dueDate || '' }); }
    })).catch(() => {})));
    lines.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'in' ? -1 : 1));
    let bal = opening;
    lines.forEach(l => { bal = r2(bal + l.amt); l.bal = bal; });
    const owed = r2(owedSubs + owedBills);
    return { job, opening, lines, balance: r2(bal), owed, owedSubs: r2(owedSubs), owedBills: r2(owedBills), owedList, after: r2(bal - owed), comingIn: r2(comingIn),
      contract: Number(job.contractValue || job.approvedOrders || 0) };
  }

  async function load() {
    const s = await coll('settings').doc('ownerCash').get().catch(() => null);
    const cfg = s && s.exists ? s.data() : {};
    const start = cfg.startDate || START_DEFAULT, openings = cfg.openings || {};
    const vendors = typeof allVendors !== 'undefined' ? allVendors : [];
    const t = await coll('todos').where('source', '==', 'bucket_transfer').get().catch(() => null);
    const bucketTodos = t ? t.docs.map(d => ({ id: d.id, ...d.data() })) : [];
    _data = { start, balance: cfg.checkingBalance, balanceDate: cfg.checkingBalanceDate || '', rows: [], blocked: false };
    const jobs = (typeof conJobs !== 'undefined' ? conJobs : []).filter(j => !['Closed Lost'].includes(j.status) && !j.archived);
    const rows = await Promise.all(jobs.map(j => jobRegister(j, start, Number(openings[j.id]) || 0, vendors, bucketTodos)));
    // Keep jobs that have money moving, money owed, or an opening balance.
    _data.rows = rows.filter(r => r.lines.length || r.owed > 0 || r.opening || r.comingIn > 0)
      .filter(r => !(r.job.status === 'Closed Completed' && Math.abs(r.balance) < 1 && r.owed < 1))
      .sort((a, b) => a.after - b.after);
  }

  function status(r) {
    if (r.balance < -0.5) return ['#f87171', 'Short', 'This job has spent more than it has brought in. It is using other jobs\' money right now.'];
    if (r.after < -0.5) return ['#f59e0b', 'Can\'t cover what it owes', 'It has money, but not enough to pay everything it owes. Collect its next payment before paying it all.'];
    return ['#34d399', 'Has its own money', 'It can pay everything it owes from its own money.'];
  }

  async function renderJobMoney(force) {
    const page = document.getElementById('ktPageJobMoney'); if (!page) return;
    if (_loading) return;
    if (!_data || force) {
      _loading = true;
      page.innerHTML = '<div class="small muted" style="padding:20px">Adding up every job\'s money…</div>';
      try { await load(); } catch (err) { page.innerHTML = `<div class="small muted" style="padding:20px">Couldn't load: ${e(err.message)}</div>`; _loading = false; return; }
      _loading = false;
    }
    draw();
  }

  function draw() {
    const page = document.getElementById('ktPageJobMoney'); if (!page || !_data) return;
    const rows = _data.rows;
    const held = rows.reduce((a, r) => a + r.balance, 0);
    const owed = rows.reduce((a, r) => a + r.owed, 0);
    const hasBal = _data.balance != null && _data.balance !== '';
    const loose = hasBal ? r2(Number(_data.balance) - held) : null;
    const startLbl = new Date(_data.start + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const tile = (label, val, color, sub) => `<div class="kt-stat"><div class="kt-stat-val" style="color:${color}">${val}</div><div class="kt-stat-label">${label}</div>${sub ? `<div class="small muted" style="margin-top:4px">${sub}</div>` : ''}</div>`;
    let h = `<div style="max-width:1200px;margin:0 auto">
      <div style="font-size:1.25rem;font-weight:800">📒 Job Money</div>
      <div class="small muted" style="margin-bottom:14px">Regular Checking is one pile of money. This splits it back out by job, like a check register for each one, so you know whose money it is before you spend it.</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-bottom:16px">
        ${tile('Regular Checking', hasBal ? money(_data.balance) : '—', 'var(--text)', hasBal ? 'as of ' + e(_data.balanceDate) : 'Travis updates this on his Cash card')}
        ${tile('Belongs to jobs', money(held), 'var(--text)', 'what each job still has, added up')}
        ${tile('Jobs still owe', money(owed), '#f59e0b', 'unpaid subs + vendor bills entered')}
        ${tile('Not tied to a job', hasBal ? money(loose) : '—', hasBal ? (loose < 0 ? '#f87171' : 'var(--text)') : 'var(--muted)', 'checking minus job money: overhead timing, money from before ' + e(startLbl) + ', or something not entered yet')}
      </div>
      ${_data.blocked ? '<div class="kt-card" style="padding:12px;margin-bottom:12px">Your login can\'t see some of the job money (invoices, receipts or sub payments). Ask Travis to give your login full access, or these numbers will be low.</div>' : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
        <button class="btn${!_sel ? ' primary' : ''}" onclick="jmSelect('')">All jobs</button>
        ${rows.map(r => `<button class="btn${_sel === r.job.id ? ' primary' : ''}" onclick="jmSelect('${r.job.id}')">${e(short(r.job))}</button>`).join('')}
        <button class="btn" onclick="renderJobMoney(true)">↻ Refresh</button>
      </div>`;
    const sel = rows.find(r => r.job.id === _sel);
    if (!rows.length) h += '<div class="kt-card" style="padding:20px">No job has money moving yet.</div>';
    else if (!sel) {
      h += `<div class="kt-card"><div style="overflow-x:auto"><table class="kt-table"><thead><tr>
        <th>Job</th><th style="text-align:right">Has in checking</th><th style="text-align:right">Still owes</th><th style="text-align:right">After paying what it owes</th><th style="text-align:right">Invoiced, not paid yet</th><th>Status</th></tr></thead><tbody>
        ${rows.map(r => { const [c, label] = status(r); return `<tr style="cursor:pointer" onclick="jmSelect('${r.job.id}')">
          <td><b>${e(name(r.job))}</b></td>
          <td style="text-align:right;font-weight:800;color:${r.balance < 0 ? '#f87171' : 'var(--text)'}">${money(r.balance)}</td>
          <td style="text-align:right">${money(r.owed)}</td>
          <td style="text-align:right;font-weight:800;color:${c}">${money(r.after)}</td>
          <td style="text-align:right">${money(r.comingIn)}</td>
          <td><span style="font-weight:800;color:${c}">● ${label}</span></td></tr>`; }).join('')}
        </tbody></table></div></div>
        <div class="small muted" style="margin-top:8px">Tap a job to see its register. Has in checking = its payments − the buckets' share − everything paid out for it, since ${e(startLbl)}. A job in red is spending other jobs' money.</div>`;
    } else {
      const [c, label, explain] = status(sel);
      h += `<div class="grid2">
        <div class="kt-card"><div class="kt-card-head"><h3>${e(name(sel.job))} · register</h3></div>
          <div style="overflow-x:auto"><table class="kt-table"><thead><tr><th>Date</th><th>What</th><th style="text-align:right">In</th><th style="text-align:right">Out</th><th style="text-align:right">Balance</th></tr></thead><tbody>
          ${sel.opening ? `<tr><td>${e(_data.start)}</td><td>Opening balance</td><td></td><td></td><td style="text-align:right;font-weight:700">${money(sel.opening)}</td></tr>` : ''}
          ${sel.lines.map(l => `<tr><td style="white-space:nowrap">${e(l.date)}</td><td>${e(l.label)}</td>
            <td style="text-align:right;color:#34d399">${l.amt > 0 ? money(l.amt) : ''}</td>
            <td style="text-align:right">${l.amt < 0 ? money(-l.amt) : ''}</td>
            <td style="text-align:right;font-weight:700;color:${l.bal < 0 ? '#f87171' : 'var(--text)'}">${money(l.bal)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nothing since ' + e(startLbl) + '.</td></tr>'}
          </tbody></table></div></div>
        <div>
          <div class="kt-card" style="padding:16px;margin-bottom:14px">
            <div style="font-size:.75rem;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;font-weight:800">Status</div>
            <div style="font-size:1.2rem;font-weight:900;color:${c};margin:4px 0">● ${label}</div>
            <div class="small muted">${explain}</div>
            <table class="kt-table" style="margin-top:10px"><tbody>
              <tr><td>Has in checking</td><td style="text-align:right;font-weight:800">${money(sel.balance)}</td></tr>
              <tr><td>− Subs still owed</td><td style="text-align:right">${money(sel.owedSubs)}</td></tr>
              <tr><td>− Vendor bills still owed</td><td style="text-align:right">${money(sel.owedBills)}</td></tr>
              <tr><td><b>After paying what it owes</b></td><td style="text-align:right;font-weight:900;color:${c}">${money(sel.after)}</td></tr>
              <tr><td>Invoiced, not paid yet</td><td style="text-align:right">${money(sel.comingIn)}</td></tr>
            </tbody></table>
          </div>
          ${sel.owedList.length ? `<div class="kt-card"><div class="kt-card-head"><h3>Still owes</h3></div><table class="kt-table"><tbody>
            ${sel.owedList.map(o => `<tr><td><b>${e(o.who)}</b><div class="small muted">${e(o.what)}${o.due ? ' · due ' + e(o.due) : ''}</div></td><td style="text-align:right;font-weight:800">${money(o.amt)}</td></tr>`).join('')}
          </tbody></table></div>` : ''}
        </div></div>`;
    }
    h += '</div>';
    page.innerHTML = h;
  }

  window.renderJobMoney = renderJobMoney;
  window.jmSelect = id => { _sel = id; draw(); };
})();
