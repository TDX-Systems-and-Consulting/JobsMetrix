// PHOTO_EST_V1 (Travis 12/28/26): on site, Jason uploads the walkthrough photos
// and talks through the work and room sizes. A Cloud Function (photoEstimateRun)
// reads the photos and answers JobsMetrix's own room questions. This file sends
// those questions, then runs the answers through the same engines the Guided
// Questions use (bathroom, kitchen, room walkthroughs), so every line is priced
// from the catalog exactly as if Jason had tapped the answers himself.
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const e = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
  let peFiles = [], peUnsub = null, peRunId = null;
  // PE_DRAFT_V1 (Travis 12/29/26): each photo saves the moment it is added, to a draft run on the job,
  // so nothing is lost if the phone locks or Jason leaves the screen before tapping Build.
  let peDraft = null, peQueue = [], peActive = 0, peSaved = 0, peFailed = 0, peLastErr = '', peDescTimer = null;

  // ---------- question schema sent to the AI ----------
  function peOpts(q) { try { return typeof q.options === 'function' ? q.options({}) : (q.options || []); } catch (x) { return []; } }
  function peQFlow(flow) {
    return flow.map(c => ({ id: c.id, label: c.label, note: c.note || undefined,
      questions: c.questions.filter(q => !q.carryFrom).map(q => ({ key: c.id + '_' + q.key,
        q: typeof q.label === 'function' ? q.label({}) : q.label,
        type: q.type === 'number' ? 'number' : 'choice', options: q.type === 'number' ? undefined : peOpts(q), note: /mil\)/.test(String(q.options)) ? 'for LVP the app adds the mil rating; answer with the grade' : undefined })) }));
  }
  function peWalk(w) {
    return w.categories.map(c => ({ id: c.id, label: c.label, gate: c.gate, steps: c.steps.map(s => {
      const o = s.onYes || {}, r = { id: s.id, q: s.text };
      if (o.ownQty) r.qty = { key: o.ownQty.key, label: o.ownQty.label, money: /\$/.test(o.ownQty.label) || undefined };
      if (o.select) r.select = { key: o.select.key, options: o.select.options };
      if (o.needs && o.needs.length) r.needs = o.needs.map(k => ({ key: k, label: (typeof GUIDED_QTY_LABELS !== 'undefined' && GUIDED_QTY_LABELS[k]) || k }));
      return r; }) }));
  }
  function peFlowFor(room) {
    if (/bath/i.test(room)) return 'bath';
    if (/kitchen/i.test(room)) return 'kitchen';
    return (typeof ROOM_WALKTHROUGHS !== 'undefined' && ROOM_WALKTHROUGHS[room]) ? 'walk' : null;
  }
  function peSchema() {
    const rooms = Object.keys((ROOM_STRUCTURE['Whole House'] || {}).rooms || {});
    const flows = { bath: peQFlow(BATHROOM_GUIDED_FLOW), kitchen: peQFlow(KITCHEN_GUIDED_FLOW) };
    const map = {}, seen = {};
    for (const r of rooms) {
      const f = peFlowFor(r); if (!f) continue;
      if (f !== 'walk') { map[r] = f; continue; }
      const sch = peWalk(ROOM_WALKTHROUGHS[r]);
      const sig = JSON.stringify(sch.map(c => [c.id, c.steps.map(s => s.id)]));
      if (!seen[sig]) { seen[sig] = 'walk_' + Object.keys(seen).length; flows[seen[sig]] = sch; }
      map[r] = seen[sig];
    }
    return { rooms: map, flows };
  }

  // ---------- answers -> priced lines (same engines as Guided Questions) ----------
  function peBathKitchen(flow, compute, room) {
    const ans = room.answers || {}, skip = new Set(room.skip || []), ctx = {}, flags = [];
    for (const c of flow) {
      for (const q of c.questions) {
        const k = c.id + '_' + q.key;
        if (q.carryFrom) { ctx[k] = ctx[q.carryFrom]; continue; }
        let skipped = false; try { skipped = !!(q.skipIf && q.skipIf(ctx)); } catch (x) {}
        if (skipped) { const v = q.skipValue !== undefined ? q.skipValue : 'N/A'; ctx[k] = v; if (q.shareKey) ctx[q.shareKey] = v; continue; }
        let v = ans[k];
        if (q.type === 'number') v = Math.max(0, Number(v) || 0);
        else {
          let opts = []; try { opts = typeof q.options === 'function' ? q.options(ctx) : (q.options || []); } catch (x) {}
          if (!opts.includes(v) && v) {
            // "Design Grade" -> "Design Grade (20 mil)" when the option list carries detail.
            const lv = String(v).toLowerCase(); const hit = opts.find(o => String(o).toLowerCase().startsWith(lv)) || opts.find(o => lv.startsWith(String(o).toLowerCase()));
            if (hit) v = hit;
          }
          if (!opts.includes(v)) {
            const def = q.isGrade ? (opts.find(o => /^design grade/i.test(o)) || 'Design Grade') : opts[0];
            if (!skip.has(c.id)) flags.push(`${c.label}: assumed "${def}"${v ? ` (AI said "${v}")` : ''}`);
            v = def;
          }
        }
        ctx[k] = v; if (q.shareKey) ctx[q.shareKey] = v;
      }
    }
    const skipLabels = new Set(flow.filter(c => skip.has(c.id)).map(c => c.label));
    const lines = (compute(ctx) || []).filter(l => !skipLabels.has(l.category) && !(l.cost === 0 && l.price === 0))
      .map(l => { const lab = /labor/i.test(l.item) && !/materials\s*\+\s*labor/i.test(l.item);
        return { category: l.category, desc: `${l.category} — ${l.item}`, qty: 1, unit: 'ea', costType: lab ? 'Labor' : 'Materials', unitCost: l.cost, unitPrice: l.price, notes: l.note || '', markup: jrMarkup(jrJob(), lab ? 'Labor' : 'Materials') }; });
    return { lines, flags };
  }
  function peWalkLines(w, room) {
    const cats = new Set(room.cats || []), steps = new Set(room.steps || []);
    const moneyKeys = new Set();
    w.categories.forEach(c => c.steps.forEach(s => { const o = s.onYes || {}; if (o.ownQty && /\$/.test(o.ownQty.label)) moneyKeys.add(o.ownQty.key); }));
    const ctx = {}; Object.entries(room.values || {}).forEach(([k, v]) => { if (!moneyKeys.has(k)) ctx[k] = v; });
    const cart = [], flags = [];
    for (const c of w.categories) {
      if (!cats.has(c.id)) continue;
      for (const s of c.steps) {
        if (!steps.has(s.id)) continue;
        const o = s.onYes || {};
        (o.needs || []).forEach(k => { ctx[k] = Number(ctx[k]) || 0; if (!ctx[k]) flags.push(`${c.label}: ${s.text} needs ${k}`); });
        if (o.ownQty) {
          if (moneyKeys.has(o.ownQty.key)) { ctx[o.ownQty.key] = 0; flags.push(`${c.label}: ${s.text.replace(/\?$/, '')} — enter the price`); }
          else { const v = Number(ctx[o.ownQty.key]); ctx[o.ownQty.key] = v > 0 ? v : 0; if (!(v > 0)) flags.push(`${c.label}: ${s.text.replace(/\?$/, '')} — quantity needed`); }
        }
        if (o.select) { const ops = o.select.options || []; if (!ops.includes(ctx[o.select.key])) { ctx[o.select.key] = ops[0]; flags.push(`${c.label}: assumed "${ops[0]}"`); } }
        let items = []; try { items = o.items(ctx) || []; } catch (x) { flags.push(`${c.label}: ${s.text} could not be priced`); }
        cart.push(...items.map(it => ({ ...it, trade: s.trade, category: c.label, stepLabel: s.label || s.text.replace(/\?$/, '') })));
      }
    }
    const lines = rwBuildLines(cart).map(l => ({ ...l, markup: (l.unitCost > 0 && l.unitPrice > 0) ? Math.round((l.unitPrice / l.unitCost - 1) * 100) : getDefaultMarkupForCostType(l.costType),
      notes: (l.unitCost || l.unitPrice) ? (l.notes || '') : 'PRICE NEEDED' + (l.notes && l.notes !== 'Enter the price' ? ' · ' + l.notes : '') }));
    return { lines, flags };
  }
  function peRoomLines(room) {
    const name = String(room.room || '').trim();
    const flow = room.flow === 'bath' || /bath/i.test(name) ? 'bath' : room.flow === 'kitchen' || /kitchen/i.test(name) ? 'kitchen' : 'walk';
    if (flow === 'bath') return { ...peBathKitchen(BATHROOM_GUIDED_FLOW, bqComputePricing, room), sub: 'Bathroom Guided Questions' };
    if (flow === 'kitchen') return { ...peBathKitchen(KITCHEN_GUIDED_FLOW, kqComputePricing, room), sub: 'Kitchen Guided Questions' };
    // PE_ROOMS_V2: rooms the app doesn't name (office, pantry, garage, porch, closet...) use the question set
    // the AI picked (room.flow = "walk_N"), mapped back to a room that has it, then the closest by name.
    const sch = peSchema(), byFlow = Object.keys(sch.rooms).find(k => sch.rooms[k] === room.flow && ROOM_WALKTHROUGHS[k]);
    const key = ROOM_WALKTHROUGHS[name] ? name : Object.keys(ROOM_WALKTHROUGHS).find(k => k.toLowerCase() === name.toLowerCase())
      || byFlow
      || (/bed|office|den|study/i.test(name) ? 'Bedroom 1' : /living|family|sun|porch/i.test(name) ? 'Living room' : /hall|closet|pantry/i.test(name) ? 'Hallway' : /garage/i.test(name) ? 'Garage' : /utility|laundry/i.test(name) ? 'Laundry' : /basement/i.test(name) ? 'Basement' : null);
    if (!key) return { lines: [], flags: [`${name}: no question set for this room — add it by hand`], sub: null };
    return { ...peWalkLines(ROOM_WALKTHROUGHS[key], room), sub: null };
  }
  // Reads the job's rooms straight from Firestore (not the on-screen estimate),
  // so it works even when the Estimate tab isn't the one open.
  async function peCommit(jobId, roomName, lines, subName) {
    const gCol = coll('jobs').doc(jobId).collection('estimateGroups');
    const gs = await gCol.get();
    let gDoc = gs.docs.find(d => String(d.data().name || '').toLowerCase() === roomName.toLowerCase());
    const gRef = gDoc ? gDoc.ref : await gCol.add({ name: roomName, order: gs.size, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    const sCol = gRef.collection('subgroups');
    const ss = await sCol.get();
    const subs = ss.docs.map(d => ({ ref: d.ref, name: String(d.data().name || '') }));
    const bySub = {};
    lines.forEach(l => { const k = subName || l.category || 'Scope'; (bySub[k] = bySub[k] || []).push(l); });
    let n = 0;
    for (const sn of Object.keys(bySub)) {
      let sg = subs.find(x => x.name.toLowerCase() === sn.toLowerCase());
      if (!sg) { sg = { ref: await sCol.add({ name: sn, order: subs.length, createdAt: firebase.firestore.FieldValue.serverTimestamp() }), name: sn }; subs.push(sg); }
      const have = (await sg.ref.collection('items').get()).size;
      let order = have;
      // PE_FAST_APPLY_V1 (Travis 12/31/26): one batched write per subgroup instead of one write per
      // line, so the open estimate redraws once per room, not hundreds of times.
      const batch = conDb.batch();
      bySub[sn].forEach(l => batch.set(sg.ref.collection('items').doc(), {
        desc: l.desc, qty: Number(l.qty) || 1, unit: l.unit || 'ea', costType: l.costType || 'Materials',
        unitCost: Number(l.unitCost) || 0, markup: Number.isFinite(l.markup) ? l.markup : jrMarkup(jrJob(), l.costType || 'Materials'), unitPrice: Number(l.unitPrice) || 0,
        notes: l.notes || '', order: order++, aiDraft: true, source: 'photo-estimate', photoEstimateId: peRunId || '',
        createdAt: firebase.firestore.FieldValue.serverTimestamp() }));
      await batch.commit();
      n += bySub[sn].length;
    }
    return n;
  }
  // JOB_RATES_V1: priced with this job's own rates, even if another job is open by then.
  async function peApply(jobId, runId, scope) {
    _jrForJob = jobId; jrUseJob(jrJob());
    try { return await peApplyLines(jobId, runId, scope); } finally { _jrForJob = null; jrUseJob(jrJob()); }
  }
  async function peApplyLines(jobId, runId, scope) {
    peRunId = runId;
    const report = [];
    let total = 0, count = 0;
    const all = scope.rooms || []; let k = 0;
    window._peApplying = true; // PE_FAST_APPLY_V1: hold estimate redraws until every room is in
    try {
    for (const room of all) {
      const name = String(room.room || '').trim(); k++; if (!name) continue;
      { const st = $('peStatus'); if (st) st.textContent = `Adding room ${k} of ${all.length}: ${name}… keep this screen open.`; }
      const { lines, flags, sub } = peRoomLines(room);
      lines.filter(l => !(Number(l.unitPrice) > 0)).forEach(l => flags.push(`${l.desc}: price needed`));
      const roomTotal = lines.reduce((t, l) => t + (Number(l.qty) || 0) * (Number(l.unitPrice) || 0), 0);
      if (lines.length) count += await peCommit(jobId, name, lines, sub);
      total += roomTotal;
      report.push({ room: name, size: room.size || '', lines: lines.length, total: Math.round(roomTotal), flags: flags.concat(peArr(room.needs)), assumptions: peArr(room.assumptions).slice(0, 8) });
    }
    } finally { window._peApplying = false; }
    { const st = $('peStatus'); if (st) st.textContent = 'Adding paint kits and overage… almost done.'; }
    try { if (typeof htSync === 'function') await htSync(jobId, true); } catch (x) {}
    await coll('jobs').doc(jobId).collection('photoEstimates').doc(runId).update({ status: 'applied', appliedAt: firebase.firestore.FieldValue.serverTimestamp(), appliedBy: conCurrentUser?.email || '', report: JSON.stringify({ total: Math.round(total), count, rooms: report }) });
    if (typeof logActivity === 'function') { try { logActivity(jobId, 'photo_estimate', `Photo estimate added ${count} lines (${'$' + Math.round(total).toLocaleString()}) across ${report.length} rooms`); } catch (x) {} }
    if (typeof loadEstimate === 'function') loadEstimate(jobId);
    return { total, count, rooms: report, summary: scope.summary || '', questions: scope.questions || [] };
  }

  const peArr = v => Array.isArray(v) ? v.map(String) : (v ? [String(v)] : []);

  // PE_PDF_V1 (Travis 12/29/26): a review PDF of a photo estimate (internal: shows costs and markup),
  // room by room with every line, quantity, unit price, and how the AI figured each number.
  async function pePdf(runId) {
    const w = window.open('', '_blank'); if (!w) { alert('Allow pop-ups to save the PDF.'); return; }
    w.document.write('<p style="font-family:sans-serif">Building the PDF…</p>');
    const d = await coll('jobs').doc(conCurrentJobId).collection('photoEstimates').doc(runId).get();
    const x = d.data() || {}; let sc = {}; try { sc = JSON.parse(x.result || '{}'); } catch (err) {}
    const job = (typeof conJobs !== 'undefined' && conJobs.find(j => j.id === conCurrentJobId)) || {};
    const money = n => '$' + Math.round(n || 0).toLocaleString();
    const m2 = n => '$' + (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    let total = 0;
    const rooms = (sc.rooms || []).map(r => { const o = peRoomLines(r); const t = o.lines.reduce((a, l) => a + (+l.qty || 0) * (+l.unitPrice || 0), 0); total += t;
      return { r, o, t, flags: [...new Set(peArr(o.flags).concat(peArr(r.needs)))] }; });
    const summary = rooms.map(z => `<tr><td>${e(z.r.room)}</td><td>${e(z.r.size || '')}</td><td class="n">${z.o.lines.length}</td><td class="n">${z.flags.length}</td><td class="n">${money(z.t)}</td></tr>`).join('');
    const body = rooms.map(z => `<section><h2>${e(z.r.room)} <span class="sz">${e(z.r.size || '')}</span><span class="rt">${money(z.t)}</span></h2>
      ${z.o.lines.length ? `<table><thead><tr><th>Line</th><th>Type</th><th class="n">Qty</th><th>Unit</th><th class="n">Unit price</th><th class="n">Total</th></tr></thead><tbody>${z.o.lines.map(l => { const lt = (+l.qty || 0) * (+l.unitPrice || 0);
        return `<tr><td>${e(l.desc)}${l.notes ? `<div class="nt">${e(l.notes)}</div>` : ''}</td><td>${e(l.costType || '')}</td><td class="n">${(+l.qty || 0).toLocaleString()}</td><td>${e(l.unit || '')}</td><td class="n">${m2(l.unitPrice)}</td><td class="n">${lt ? money(lt) : '<span class="w">price needed</span>'}</td></tr>`; }).join('')}</tbody></table>` : '<p class="nt">No lines priced for this room.</p>'}
      ${peArr(z.r.assumptions).length ? `<h3>How the numbers were figured</h3><ul>${peArr(z.r.assumptions).map(a => `<li>${e(a)}</li>`).join('')}</ul>` : ''}
      ${z.flags.length ? `<h3 class="w">To check before sending</h3><ul class="w">${z.flags.map(a => `<li>${e(a)}</li>`).join('')}</ul>` : ''}</section>`).join('');
    w.document.open(); w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Photo Estimate ${e(job.jobNumber || '')} ${e(job.address || '')}</title><style>
      @page{size:letter;margin:.55in} body{font:10px/1.35 -apple-system,Segoe UI,Arial,sans-serif;color:#1d2433;margin:0}
      h1{font-size:18px;color:#14213D;margin:0 0 2px} .sub{color:#5B6472;margin-bottom:10px} h2{font-size:13px;color:#14213D;margin:16px 0 4px;border-bottom:1.5px solid #14213D;padding-bottom:2px}
      h2 .sz{font-weight:400;color:#5B6472;font-size:10px;margin-left:6px} h2 .rt{float:right} h3{font-size:10px;margin:6px 0 2px}
      table{width:100%;border-collapse:collapse;margin-top:3px} th{background:#F3F5F8;text-align:left;font-weight:700;border-bottom:1px solid #14213D;padding:3px 4px}
      td{border-bottom:.5px solid #D9DEE5;padding:3px 4px;vertical-align:top} .n{text-align:right;white-space:nowrap} .nt{color:#5B6472;font-size:8.5px} .w{color:#9A5B00}
      ul{margin:2px 0 0 14px;padding:0} section{break-inside:auto} tr{break-inside:avoid} .tot td{font-weight:700;border-top:1.5px solid #14213D}
      .bar{position:sticky;top:0;background:#fff;padding:6px 0;margin-bottom:6px} @media print{.bar{display:none}}</style></head><body>
      <div class="bar"><button onclick="print()" style="padding:8px 14px;font-size:13px">Save as PDF</button> <span class="nt">Choose "Save as PDF" as the printer.</span></div>
      <h1>Photo Estimate review: ${e(job.address || '')}</h1>
      <div class="sub">${e(job.jobNumber || '')} · ${new Date().toLocaleDateString()} · AI draft, internal only (shows costs and markup)</div>
      <p><b>Draft total: ${money(total)}</b> across ${rooms.length} rooms. Every price comes from the JobsMetrix catalog and guided-question pricing; the AI only chose the scope, grades and quantities. How each quantity was figured is listed under each room.</p>
      ${sc.summary ? `<p class="nt">${e(sc.summary)}</p>` : ''}
      <table><thead><tr><th>Room</th><th>Size</th><th class="n">Lines</th><th class="n">To check</th><th class="n">Total</th></tr></thead><tbody>${summary}<tr class="tot"><td>Total</td><td></td><td></td><td></td><td class="n">${money(total)}</td></tr></tbody></table>
      ${peArr(sc.questions).length ? `<h3>Questions to confirm with Jason</h3><ul>${peArr(sc.questions).map(q => `<li>${e(q)}</li>`).join('')}</ul>` : ''}
      ${body}</body></html>`);
    w.document.close();
  }

  // ---------- screen ----------
  function peModal() {
    let m = $('peModal'); if (m) return m;
    m = document.createElement('div'); m.id = 'peModal';
    m.style.cssText = 'position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.7);display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:24px 12px';
    m.innerHTML = `<div class="kt-card" style="width:min(720px,100%);padding:18px 18px 16px;background:var(--panel,#111);border-radius:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><div style="font-weight:800;font-size:1.05rem">📸 Photo Estimate</div><button class="btn" onclick="peClose()">Close</button></div>
      <div id="peBody"></div></div>`;
    document.body.appendChild(m); return m;
  }
  function peClose() { const m = $('peModal'); if (m) m.remove(); if (peUnsub) { peUnsub(); peUnsub = null; } }
  function peFormHtml() {
    return `<div class="small muted" style="margin-bottom:10px;line-height:1.5">Add all the photos, then talk through the job: each room, its size (like "kitchen 12 by 14"), and the work. Tap the microphone on your keyboard to talk instead of type. JobsMetrix reads the photos, answers the room questions, and prices every line from the catalog.</div>
      <input id="peFiles" type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none" onchange="peAddFiles(this.files);this.value=''">
      <button type="button" id="pePick" class="btn-amber" style="display:block;width:100%;text-align:center;padding:12px" onclick="document.getElementById('peFiles').click()">Add photos</button>
      <div id="peCount" style="margin:8px 0 6px;font-weight:700">No photos added yet.</div>
      <div id="peThumbs" style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:10px"></div>
      <input id="peNotesFile" type="file" accept="application/pdf,.pdf" multiple style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none" onchange="peAddNotes(this.files);this.value=''">
      <button type="button" class="btn" style="display:block;width:100%;text-align:center;padding:10px;margin-bottom:6px" onclick="document.getElementById('peNotesFile').click()">📄 Attach notes (PDF)</button>
      <div id="peNotesList" class="small" style="margin-bottom:8px"></div>
      <textarea id="peDesc" rows="8" oninput="peDescChanged()" style="width:100%;font-size:.95rem" placeholder="Example: Kitchen 12 by 14, new cabinets and countertops, design grade, LVP floor. Full bath 1, 5 by 8, gut it, tub surround, new vanity and toilet. Bedroom 1, 11 by 12, paint and carpet…"></textarea>
      <button class="btn-amber" id="peGo" style="width:100%;padding:12px;margin-top:10px;font-size:1rem" onclick="peStart()">Build the estimate</button>
      <div id="peStatus" class="small" style="margin-top:10px"></div>
      <div id="peRuns" style="margin-top:14px"></div>`;
  }
  async function openPhotoEstimate() {
    if (!conCurrentJobId) { alert('Open a job first.'); return; }
    peFiles = []; peDraft = null; peDraftP = null; peQueue = []; peSaved = 0; peFailed = 0; peLastErr = '';
    peModal(); $('peBody').innerHTML = peFormHtml(); peLoadRuns();
    try {
      const me = conCurrentUser?.email || '';
      const s = await coll('jobs').doc(conCurrentJobId).collection('photoEstimates').where('status', '==', 'draft').get();
      const d = s.docs.filter(x => (x.data().createdBy || '') === me).sort((a, b) => ((b.data().createdAt || {}).seconds || 0) - ((a.data().createdAt || {}).seconds || 0))[0];
      if (d) {
        const x = d.data(); peDraft = { ref: d.ref, id: d.id, paths: x.photoPaths || [] }; peSaved = peDraft.paths.length;
        if (x.description) $('peDesc').value = x.description;
        peDraft.notes = x.notes || []; peNotesUi();
        peCountUi();
      }
    } catch (x) {}
  }
  async function peLoadRuns() {
    const el = $('peRuns'); if (!el) return;
    try {
      const s = await coll('jobs').doc(conCurrentJobId).collection('photoEstimates').orderBy('createdAt', 'desc').limit(5).get();
      if (s.empty) { el.innerHTML = ''; return; }
      el.innerHTML = '<div class="small muted" style="margin-bottom:4px">Earlier photo estimates on this job</div>' + s.docs.map(d => { const x = d.data();
        const when = x.createdAt && x.createdAt.toDate ? x.createdAt.toDate().toLocaleString() : '';
        const btn = x.status === 'error' ? `<button class="btn-amber" style="padding:4px 10px;font-size:.78rem" onclick="peRetry('${d.id}')">Try again</button>` : x.status === 'ready' ? `<button class="btn-amber" style="padding:4px 10px;font-size:.78rem" onclick="peApplyRun('${d.id}')">Add to estimate</button>`
          : x.status === 'applied' ? `<button class="btn" style="padding:4px 10px;font-size:.78rem" onclick="peShowReport('${d.id}')">See report</button>` : '';
        const pdf = (x.status === 'ready' || x.status === 'applied') ? ` <button class="btn" style="padding:4px 10px;font-size:.78rem" onclick="pePdf('${d.id}')">📄 PDF</button>` : '';
        return `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--line)"><span class="small">${e(when)} · ${(x.photoPaths || []).length || x.photoCount || 0} photos · <b>${e(x.status)}</b>${x.progress && !/Ready/.test(x.progress) ? " · " + e(x.progress) : ""}${x.error ? ' · ' + e(x.error) : ''}</span><span>${btn}${pdf}</span></div>`; }).join('');
    } catch (x) { el.innerHTML = ''; }
  }
  let peDraftP = null;
  function peEnsureDraft() {
    if (peDraft) return Promise.resolve(peDraft);
    if (!peDraftP) peDraftP = peMakeDraft().catch(x => { peDraftP = null; throw x; });
    return peDraftP;
  }
  async function peMakeDraft() {
    const ref = coll('jobs').doc(conCurrentJobId).collection('photoEstimates').doc();
    await ref.set({ status: 'draft', progress: 'Saving photos', description: ($('peDesc') && $('peDesc').value || '').trim(), photoPaths: [], photoCount: 0,
      companyId: currentCompanyId, createdBy: conCurrentUser?.email || '', createdByName: (typeof myName === 'function' ? myName() : ''), createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    peDraft = { ref, id: ref.id, paths: [], jobId: conCurrentJobId };
    return peDraft;
  }
  function peCountUi() {
    const c = $('peCount'), b = $('pePick'); if (!c) return;
    const waiting = peQueue.length + peActive;
    if (!peSaved && !waiting && !peFailed) { c.textContent = 'No photos added yet.'; return; }
    c.innerHTML = `<span style="color:#4ade80">✓ ${peSaved} photo${peSaved === 1 ? '' : 's'} saved to this job</span>`
      + (waiting ? ` <span class="muted">· saving ${waiting} more… keep this screen open</span>` : '')
      + (peFailed ? ` <span style="color:#f3b33d">· ${peFailed} didn't save (${e(peLastErr)}); add them again</span>` : '')
      + (!waiting ? '<div class="small muted" style="font-weight:400;margin-top:2px">Saved even if you close this. Next: talk through the rooms below, then tap Build.</div>' : '');
    if (b) b.textContent = 'Add more photos';
  }
  function pePump() {
    while (peActive < 4 && peQueue.length) {
      const f = peQueue.shift(); peActive++;
      (async () => {
        try {
          const d = await peEnsureDraft(); const blob = await peResize(f);
          const path = `companies/${currentCompanyId}/jobs/${d.jobId || conCurrentJobId}/photos/pe-${d.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`;
          await conStorage.ref(path).put(blob, { contentType: 'image/jpeg' });
          await d.ref.update({ photoPaths: firebase.firestore.FieldValue.arrayUnion(path), photoCount: firebase.firestore.FieldValue.increment(1) });
          d.paths.push(path); peSaved++;
        } catch (x) { peFailed++; peLastErr = (x && (x.code || x.message)) || 'error'; }
        peActive--; peCountUi(); pePump();
      })();
    }
    peCountUi();
  }
  function peAddFiles(list) {
    const got = [...(list || [])];
    const imgs = got.filter(f => !f.type || /^image\//.test(f.type) || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name));
    if (!got.length) { const c = $('peCount'); if (c) c.innerHTML = '<span style="color:#f3b33d">No photos came through from the picker. Tap Add photos and try again; for a shared album, wait for the photos to finish loading before tapping Add.</span>'; return; }
    const room = Math.max(0, 500 - peSaved - peQueue.length - peActive); // PE_LIMITS_V1: was 300
    if (imgs.length > room) alert(`Only ${room} more photo${room === 1 ? '' : 's'} fit (500 per estimate). ${imgs.length - room} were left out.`);
    imgs.slice(0, room).forEach(f => peQueue.push(f));
    peFiles = peFiles.concat(imgs.slice(0, room));
    const t = $('peThumbs'); if (t) { t.innerHTML = '';
      peFiles.slice(0, 24).forEach(f => { const im = document.createElement('img'); im.src = URL.createObjectURL(f); im.style.cssText = 'width:54px;height:54px;object-fit:cover;border-radius:6px'; t.appendChild(im); });
      if (peFiles.length > 24) { const m = document.createElement('div'); m.className = 'small muted'; m.style.cssText = 'align-self:center;padding-left:4px'; m.textContent = `+${peFiles.length - 24} more`; t.appendChild(m); } }
    pePump();
  }
  // PE_NOTES_PDF_V1 (Travis 12/29/26): Jason talks to his own AI, which writes a PDF of the walkthrough.
  // Attach it here; the AI reads it with the photos, the same way it reads the typed description.
  function peNotesUi() {
    const el = $('peNotesList'); if (!el) return;
    const n = (peDraft && peDraft.notes) || [];
    el.innerHTML = n.length ? n.map(x => `<div style="color:#4ade80">✓ ${e(x.name)} attached</div>`).join('') + '<div class="muted">The AI reads these with the photos. You can still add more in the box below.</div>' : '';
  }
  async function peAddNotes(list) {
    const files = [...(list || [])].filter(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
    if (!files.length) { alert('Pick a PDF file.'); return; }
    const el = $('peNotesList');
    for (const f of files) {
      if (f.size > 20 * 1024 * 1024) { alert(f.name + ' is over 20 MB. Send a smaller PDF.'); continue; }
      try {
        if (el) el.insertAdjacentHTML('beforeend', `<div class="muted" id="peNoteUp">Saving ${e(f.name)}…</div>`);
        const d = await peEnsureDraft();
        const path = `companies/${currentCompanyId}/jobs/${d.jobId || conCurrentJobId}/photos/pe-${d.id}-notes-${Date.now()}.pdf`;
        await conStorage.ref(path).put(f, { contentType: 'application/pdf' });
        const note = { path, name: String(f.name || 'notes.pdf').slice(0, 120) };
        await d.ref.update({ notes: firebase.firestore.FieldValue.arrayUnion(note) });
        d.notes = (d.notes || []).concat(note);
      } catch (x) { alert('Could not save ' + f.name + ': ' + ((x && (x.code || x.message)) || 'error')); }
      const up = $('peNoteUp'); if (up) up.remove();
    }
    peNotesUi();
  }
  function peDescChanged() {
    clearTimeout(peDescTimer);
    peDescTimer = setTimeout(async () => { const v = ($('peDesc').value || '').trim(); if (!v) return; try { const d = await peEnsureDraft(); await d.ref.update({ description: v }); } catch (x) {} }, 1200);
  }
  function peResize(file) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => { const max = 1280, s = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
        c.toBlob(b => b ? res(b) : rej(new Error('Could not read photo')), 'image/jpeg', 0.72); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read ' + file.name)); };
      img.src = url;
    });
  }
  async function peStart() {
    const jobId = conCurrentJobId, desc = ($('peDesc').value || '').trim(), st = $('peStatus'), go = $('peGo');
    const hasNotes = !!(peDraft && (peDraft.notes || []).length);
    if (!peSaved && !peQueue.length && !peActive && !desc && !hasNotes) { alert('Add photos and talk through the job first.'); return; }
    if (!desc && !hasNotes && !confirm('No description yet. The estimate will come from the photos alone, without room sizes. Build it anyway?')) return;
    go.disabled = true;
    while (peQueue.length || peActive) { st.textContent = `Finishing ${peQueue.length + peActive} photo${peQueue.length + peActive === 1 ? '' : 's'}… keep this screen open.`; await new Promise(r => setTimeout(r, 700)); }
    const d = await peEnsureDraft();
    const fresh = (await d.ref.get()).data() || {};
    const photoPaths = fresh.photoPaths || d.paths;
    if (!photoPaths.length && !desc && !hasNotes) { st.innerHTML = '<span style="color:#ef5350">None of the photos saved (' + e(peLastErr) + '). Check the signal and add them again.</span>'; go.disabled = false; return; }
    st.textContent = 'Reading the photos now; this takes a few minutes for a full house. You can keep working; the estimate fills in when it is done.';
    await d.ref.update({ status: 'queued', description: desc, photoPaths, failedUploads: peFailed, uploadError: peLastErr, schema: JSON.stringify(peSchema()) });
    const runId = d.id; peDraft = null; peDraftP = null;
    peWatch(jobId, runId);
  }
  // Retry a failed run with the same photos and notes (PE_ROOMS_V2). Photos are read again from scratch.
  async function peRetry(runId) {
    const ref = coll('jobs').doc(conCurrentJobId).collection('photoEstimates').doc(runId);
    const st = $('peStatus'); if (st) st.textContent = 'Starting again…';
    await ref.update({ status: 'retrying', error: '', reuseNotes: false, photoNotes: firebase.firestore.FieldValue.delete(), walkText: firebase.firestore.FieldValue.delete(), schema: JSON.stringify(peSchema()) });
    await ref.update({ status: 'queued' });
    peWatch(conCurrentJobId, runId);
  }
  function peWatch(jobId, runId) {
    if (peUnsub) peUnsub();
    let applying = false;
    peUnsub = coll('jobs').doc(jobId).collection('photoEstimates').doc(runId).onSnapshot(async d => {
      const x = d.data() || {}, st = $('peStatus');
      if (st && x.progress) st.textContent = x.progress + '…';
      if (x.status === 'error') { if (st) st.innerHTML = `<span style="color:#ef5350">Could not build it: ${e(x.error || '')}</span> <button class="btn-amber" style="padding:4px 10px;font-size:.8rem" onclick="peRetry('${runId}')">Try again</button>`; const go = $('peGo'); if (go) go.disabled = false; peUnsub && peUnsub(); peUnsub = null; }
      if (x.status === 'ready' && !applying) {
        applying = true; peUnsub && peUnsub(); peUnsub = null;
        if (st) st.textContent = 'Adding the lines to the estimate…';
        try { const scope = JSON.parse(x.result || '{}'); const r = await peApply(jobId, runId, scope); peReport(r); }
        catch (err) { if (st) st.innerHTML = `<span style="color:#ef5350">Could not add it: ${e(err.message)}</span>`; }
      }
    });
  }
  async function peApplyRun(runId) {
    const d = await coll('jobs').doc(conCurrentJobId).collection('photoEstimates').doc(runId).get();
    const x = d.data() || {}; if (x.status !== 'ready') { alert('That one is ' + x.status + '.'); return; }
    $('peStatus').textContent = 'Adding the lines to the estimate…';
    try { peReport(await peApply(conCurrentJobId, runId, JSON.parse(x.result || '{}'))); } catch (err) { alert(err.message); }
  }
  async function peShowReport(runId) {
    const d = await coll('jobs').doc(conCurrentJobId).collection('photoEstimates').doc(runId).get();
    const x = d.data() || {}; let r = {}; try { r = JSON.parse(x.report || '{}'); } catch (err) {}
    let sc = {}; try { sc = JSON.parse(x.result || '{}'); } catch (err) {}
    peReport({ ...r, summary: sc.summary, questions: sc.questions });
  }
  function peReport(r) {
    const money = n => '$' + Math.round(n || 0).toLocaleString();
    const flagsN = (r.rooms || []).reduce((t, x) => t + (x.flags || []).length, 0);
    $('peBody').innerHTML = `<div style="font-weight:800;font-size:1.1rem;margin-bottom:2px">Draft estimate: ${money(r.total)}</div>
      <div class="small muted" style="margin-bottom:10px">${r.count || 0} lines added across ${(r.rooms || []).length} rooms, priced from the catalog. Every line is marked as an AI draft. ${flagsN ? `<b style="color:#f3b33d">${flagsN} item${flagsN === 1 ? '' : 's'} to check</b> below.` : ''}</div>
      ${r.summary ? `<div class="small" style="margin-bottom:10px">${e(r.summary)}</div>` : ''}
      ${(r.rooms || []).map(x => `<div style="border-top:1px solid var(--line);padding:8px 0"><div style="display:flex;justify-content:space-between;font-weight:700"><span>${e(x.room)}${x.size ? ` <span class="small muted">${e(x.size)}</span>` : ''}</span><span>${money(x.total)}</span></div>
        ${(x.flags || []).length ? `<ul class="small" style="margin:4px 0 0 18px;color:#f3b33d">${x.flags.map(f => `<li>${e(f)}</li>`).join('')}</ul>` : ''}
        ${(x.assumptions || []).length ? `<details class="small muted" style="margin-top:4px"><summary style="cursor:pointer">How the numbers were figured</summary><ul style="margin:4px 0 0 18px">${x.assumptions.map(a => `<li>${e(a)}</li>`).join('')}</ul></details>` : ''}</div>`).join('')}
      ${(r.questions || []).length ? `<div style="margin-top:10px;font-weight:700">Confirm with Jason</div><ul class="small" style="margin:4px 0 0 18px">${r.questions.map(q => `<li>${e(q)}</li>`).join('')}</ul>` : ''}
      <button class="btn-amber" style="width:100%;padding:11px;margin-top:12px" onclick="peClose()">Review the estimate</button>`;
  }
  Object.assign(window, { pePdf, peRetry, peAddNotes, peDescChanged, openPhotoEstimate, peClose, peAddFiles, peStart, peApplyRun, peShowReport, peSchema, peRoomLines });
})();
