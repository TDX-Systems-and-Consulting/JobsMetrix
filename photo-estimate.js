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
        return { category: l.category, desc: `${l.category} — ${l.item}`, qty: 1, unit: 'ea', costType: lab ? 'Labor' : 'Materials', unitCost: l.cost, unitPrice: l.price, notes: l.note || '', markup: lab ? 17 : 20 }; });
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
    const key = ROOM_WALKTHROUGHS[name] ? name : Object.keys(ROOM_WALKTHROUGHS).find(k => k.toLowerCase() === name.toLowerCase())
      || (/bed/i.test(name) ? 'Bedroom 1' : /living|family|den/i.test(name) ? 'Living room' : null);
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
      await Promise.all(bySub[sn].map(l => sg.ref.collection('items').add({
        desc: l.desc, qty: Number(l.qty) || 1, unit: l.unit || 'ea', costType: l.costType || 'Materials',
        unitCost: Number(l.unitCost) || 0, markup: Number.isFinite(l.markup) ? l.markup : 20, unitPrice: Number(l.unitPrice) || 0,
        notes: l.notes || '', order: order++, aiDraft: true, source: 'photo-estimate', photoEstimateId: peRunId || '',
        createdAt: firebase.firestore.FieldValue.serverTimestamp() })));
      n += bySub[sn].length;
    }
    return n;
  }
  async function peApply(jobId, runId, scope) {
    peRunId = runId;
    const report = [];
    let total = 0, count = 0;
    for (const room of scope.rooms || []) {
      const name = String(room.room || '').trim(); if (!name) continue;
      const { lines, flags, sub } = peRoomLines(room);
      lines.filter(l => !(Number(l.unitPrice) > 0)).forEach(l => flags.push(`${l.desc}: price needed`));
      const roomTotal = lines.reduce((t, l) => t + (Number(l.qty) || 0) * (Number(l.unitPrice) || 0), 0);
      if (lines.length) count += await peCommit(jobId, name, lines, sub);
      total += roomTotal;
      report.push({ room: name, size: room.size || '', lines: lines.length, total: Math.round(roomTotal), flags: flags.concat((room.needs || []).map(String)), assumptions: (room.assumptions || []).map(String).slice(0, 8) });
    }
    try { if (typeof htSync === 'function') await htSync(jobId, true); } catch (x) {}
    await coll('jobs').doc(jobId).collection('photoEstimates').doc(runId).update({ status: 'applied', appliedAt: firebase.firestore.FieldValue.serverTimestamp(), appliedBy: conCurrentUser?.email || '', report: JSON.stringify({ total: Math.round(total), count, rooms: report }) });
    if (typeof logActivity === 'function') { try { logActivity(jobId, 'photo_estimate', `Photo estimate added ${count} lines (${'$' + Math.round(total).toLocaleString()}) across ${report.length} rooms`); } catch (x) {} }
    if (typeof loadEstimate === 'function') loadEstimate(jobId);
    return { total, count, rooms: report, summary: scope.summary || '', questions: scope.questions || [] };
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
      <textarea id="peDesc" rows="8" style="width:100%;font-size:.95rem" placeholder="Example: Kitchen 12 by 14, new cabinets and countertops, design grade, LVP floor. Full bath 1, 5 by 8, gut it, tub surround, new vanity and toilet. Bedroom 1, 11 by 12, paint and carpet…"></textarea>
      <button class="btn-amber" id="peGo" style="width:100%;padding:12px;margin-top:10px;font-size:1rem" onclick="peStart()">Build the estimate</button>
      <div id="peStatus" class="small" style="margin-top:10px"></div>
      <div id="peRuns" style="margin-top:14px"></div>`;
  }
  async function openPhotoEstimate() {
    if (!conCurrentJobId) { alert('Open a job first.'); return; }
    peFiles = []; peModal(); $('peBody').innerHTML = peFormHtml(); peLoadRuns();
  }
  async function peLoadRuns() {
    const el = $('peRuns'); if (!el) return;
    try {
      const s = await coll('jobs').doc(conCurrentJobId).collection('photoEstimates').orderBy('createdAt', 'desc').limit(5).get();
      if (s.empty) { el.innerHTML = ''; return; }
      el.innerHTML = '<div class="small muted" style="margin-bottom:4px">Earlier photo estimates on this job</div>' + s.docs.map(d => { const x = d.data();
        const when = x.createdAt && x.createdAt.toDate ? x.createdAt.toDate().toLocaleString() : '';
        const btn = x.status === 'ready' ? `<button class="btn-amber" style="padding:4px 10px;font-size:.78rem" onclick="peApplyRun('${d.id}')">Add to estimate</button>`
          : x.status === 'applied' ? `<button class="btn" style="padding:4px 10px;font-size:.78rem" onclick="peShowReport('${d.id}')">See report</button>` : '';
        return `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--line)"><span class="small">${e(when)} · ${(x.photoPaths || []).length || x.photoCount || 0} photos · <b>${e(x.status)}</b>${x.progress && !/Ready/.test(x.progress) ? " · " + e(x.progress) : ""}${x.error ? ' · ' + e(x.error) : ''}</span>${btn}</div>`; }).join('');
    } catch (x) { el.innerHTML = ''; }
  }
  function peAddFiles(list) {
    const got = [...(list || [])];
    const imgs = got.filter(f => !f.type || /^image\//.test(f.type) || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name));
    peFiles = peFiles.concat(imgs).slice(0, 300);
    const n = peFiles.length, c = $('peCount'), b = $('pePick');
    if (!got.length) { c.innerHTML = '<span style="color:#f3b33d">No photos came through from the picker. Tap Add photos and try again; for a shared album, wait for the photos to finish loading before tapping Add.</span>'; return; }
    c.innerHTML = `<span style="color:#4ade80">✓ ${n} photo${n === 1 ? '' : 's'} added</span>${n >= 300 ? ' (300 max)' : ''}. Next: talk through the rooms below, then tap Build.`;
    if (b) b.textContent = 'Add more photos';
    const t = $('peThumbs'); if (t) { t.innerHTML = '';
      peFiles.slice(0, 24).forEach(f => { const im = document.createElement('img'); im.src = URL.createObjectURL(f); im.style.cssText = 'width:54px;height:54px;object-fit:cover;border-radius:6px'; t.appendChild(im); });
      if (n > 24) { const m = document.createElement('div'); m.className = 'small muted'; m.style.cssText = 'align-self:center;padding-left:4px'; m.textContent = `+${n - 24} more`; t.appendChild(m); } }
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
    if (!peFiles.length && !desc) { alert('Add photos and talk through the job first.'); return; }
    if (!desc && !confirm('No description yet. The estimate will come from the photos alone, without room sizes. Build it anyway?')) return;
    go.disabled = true;
    const runRef = coll('jobs').doc(jobId).collection('photoEstimates').doc();
    await runRef.set({ status: 'uploading', progress: `Uploading photos 0 of ${peFiles.length}`, description: desc, photoCount: peFiles.length, companyId: currentCompanyId,
      createdBy: conCurrentUser?.email || '', createdByName: (typeof myName === 'function' ? myName() : ''), createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    const paths = []; let done = 0, failed = 0, lastErr = '';
    const one = async (f, i) => {
      try { const b = await peResize(f); const path = `companies/${currentCompanyId}/jobs/${jobId}/photos/pe-${runRef.id}-${String(i + 1).padStart(3, '0')}.jpg`;
        await conStorage.ref(path).put(b, { contentType: 'image/jpeg' }); paths[i] = path; }
      catch (x) { failed++; lastErr = (x && (x.code || x.message)) || 'error'; }
      done++; st.textContent = `Uploading photos ${done} of ${peFiles.length}… Keep this screen open.`;
      if (done % 10 === 0) runRef.update({ progress: `Uploading photos ${done} of ${peFiles.length}`, failedUploads: failed }).catch(() => {});
    };
    for (let i = 0; i < peFiles.length; i += 4) await Promise.all(peFiles.slice(i, i + 4).map((f, k) => one(f, i + k)));
    const photoPaths = paths.filter(Boolean);
    st.textContent = 'Photos uploaded. Reading them now; this takes a few minutes for a full house. You can keep working; the estimate fills in when it is done.';
    if (!photoPaths.length && peFiles.length) { await runRef.update({ status: 'error', error: 'No photos uploaded (' + lastErr + ')' }); st.innerHTML = '<span style="color:#ef5350">None of the photos uploaded (' + e(lastErr) + '). Check the signal and try again.</span>'; go.disabled = false; return; }
    await runRef.update({ status: 'queued', photoPaths, failedUploads: failed, uploadError: lastErr, schema: JSON.stringify(peSchema()) });
    peWatch(jobId, runRef.id);
  }
  function peWatch(jobId, runId) {
    if (peUnsub) peUnsub();
    let applying = false;
    peUnsub = coll('jobs').doc(jobId).collection('photoEstimates').doc(runId).onSnapshot(async d => {
      const x = d.data() || {}, st = $('peStatus');
      if (st && x.progress) st.textContent = x.progress + '…';
      if (x.status === 'error') { if (st) st.innerHTML = `<span style="color:#ef5350">Could not build it: ${e(x.error || '')}</span>`; const go = $('peGo'); if (go) go.disabled = false; peUnsub && peUnsub(); peUnsub = null; }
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
  Object.assign(window, { openPhotoEstimate, peClose, peAddFiles, peStart, peApplyRun, peShowReport, peSchema, peRoomLines });
})();
