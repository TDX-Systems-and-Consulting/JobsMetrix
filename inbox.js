// ============================================================
// QUICK_CAPTURE_V1 (Travis 12/13/26): "screenshot + talk" inbox.
// Add screenshots of a text/email, tap the mic and say what it's about,
// tap Send. The quickCaptureOnCreate Cloud Function reads it with AI,
// matches the job, and files a job note + to-dos (and a to-do back to the
// sender for anything only they know). Unsure matches wait here for a
// person to pick the job.
// Data: companies/{cid}/jobs/_inbox/captures/{id}
// Photos: companies/{cid}/jobs/_inbox/photos/{file}
// ============================================================
const QC_DOC = '_inbox';
const QC_PARKED = ['needs_job', 'lead', 'new_job', 'error'];
const QC_MAX_PHOTOS = 500; // QC_PHOTOS_V2: was 4
const qcColl = () => coll('jobs').doc(QC_DOC).collection('captures');
const qcEsc = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
let _qcBadgeUnsub = null, _qcBadgeItems = [];
let _qcFiles = [], _qcUnsub = null, _qcItems = [], _qcRec = null, _qcTab = 'send';
const QC_STATUS = {
  new: ['⏳', 'Sent, waiting to be read'], reading: ['🔎', 'Reading…'], read: ['🔎', 'Filing…'],
  filed: ['✅', 'Filed'], needs_job: ['🟡', 'Needs a job picked'], lead: ['🟣', 'Looks like a lead'], new_job: ['🆕', 'Needs a new job'], error: ['⚠️', 'Could not read'], dismissed: ['✔️', 'Cleared'],
};

// Shrink photos before upload (phone screenshots are often 2–5 MB).
function qcShrink(file, maxSide = 1800, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const s = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob(b => b ? resolve(b) : reject(new Error('Could not read that image')), 'image/jpeg', quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that image')); };
    img.src = url;
  });
}

async function renderQuickCapture() {
  const page = document.getElementById('ktPageInbox'); if (!page) return;
  localStorage.setItem('qcLastSeen', String(Date.now())); qcUpdateBadge();
  page.innerHTML = '<div class="small muted" style="padding:20px">Loading Quick Capture…</div>';
  let team = [];
  try { team = typeof noteTeamList === 'function' ? await noteTeamList() : []; } catch (e) {}
  const lastTo = localStorage.getItem('qcAssignee') || '';
  const me = (typeof conCurrentUser !== 'undefined' && conCurrentUser && conCurrentUser.email || '').toLowerCase();
  const sendTo = team.filter(m => m.email && m.email.toLowerCase() !== me);
  const jobs = (typeof conJobs !== 'undefined' ? conJobs : []).slice().sort((a, b) => String(b.jobNumber || '').localeCompare(String(a.jobNumber || '')));
  const canTalk = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  page.innerHTML = `
    <div style="max-width:720px;margin:0 auto">
      <div style="display:flex;gap:6px;margin-bottom:14px">
        <button class="btn${_qcTab === 'send' ? ' primary' : ''}" onclick="qcSetTab('send')">➕ New</button>
        <button class="btn${_qcTab === 'inbox' ? ' primary' : ''}" onclick="qcSetTab('inbox')">📥 Inbox <span id="qcNeedCount"></span></button>
      </div>
      <div id="qcSend" style="display:${_qcTab === 'send' ? 'block' : 'none'}">
        <div class="kt-card" style="padding:16px;display:flex;flex-direction:column;gap:14px">
          <div>
            <div style="font-weight:700;margin-bottom:6px">1. Photos, videos or screenshots <span class="small muted">(as many as you need, up to ${QC_MAX_PHOTOS})</span></div>
            <label class="btn" style="display:inline-block;cursor:pointer">📷 Add photos / videos
              <input type="file" accept="image/*,video/*" multiple style="display:none" onchange="qcAddFiles(this)"></label>
            <label class="btn" style="display:inline-block;cursor:pointer;margin-left:6px">📎 Add files <span class="small muted">(PDF, Word, Excel)</span>
              <input type="file" accept=".pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.rtf,application/pdf" multiple style="display:none" onchange="qcAddDocs(this)"></label>
            <div id="qcThumbs" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"></div>
          </div>
          <div>
            <div style="font-weight:700;margin-bottom:6px">2. Say what it's about</div>
            <div class="small muted" style="margin-bottom:6px">Who it is, which job, what they need, what you promised, budget, anything that's in your head.</div>
            <textarea id="qcText" rows="5" placeholder="Talk or type…" style="width:100%;padding:10px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text);font-size:1rem"></textarea>
            ${canTalk ? `<button class="btn" id="qcMicBtn" onclick="qcToggleMic()" style="margin-top:8px;width:100%;padding:14px;font-size:1.05rem">🎙 Tap to talk</button>`
              : `<div class="small muted" style="margin-top:6px">Tip: tap the 🎙 on your phone's keyboard to talk instead of typing.</div>`}
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px">
            <div><div style="font-weight:700;margin-bottom:6px">Who should handle it</div>
              <select id="qcAssignee" style="width:100%;padding:8px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text)">
                <option value="">Anyone (to-do unassigned)</option>
                ${sendTo.map(m => `<option value="${qcEsc(m.email)}" ${m.email === lastTo ? 'selected' : ''}>${qcEsc(m.name || m.email)}${m.role ? ' · ' + qcEsc(m.role) : ''}</option>`).join('')}
              </select></div>
            <div><div style="font-weight:700;margin-bottom:6px">Job <span class="small muted">(optional)</span></div>
              <select id="qcJob" style="width:100%;padding:8px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text)">
                <option value="">Let JobsMetrix figure it out</option>
                ${jobs.map(j => `<option value="${qcEsc(j.id)}">${qcEsc(typeof jobTitle === 'function' ? jobTitle(j) : (j.jobNumber || j.name))}</option>`).join('')}
              </select></div>
          </div>
          <button class="btn primary" id="qcSendBtn" onclick="qcSend()" style="padding:14px;font-size:1.05rem">📨 Send to JobsMetrix</button>
          <div id="qcMsg" class="small"></div>
        </div>
      </div>
      <div id="qcInbox" style="display:${_qcTab === 'inbox' ? 'block' : 'none'}"></div>
    </div>`;
  qcRenderThumbs();
  qcListen();
}
window.renderQuickCapture = renderQuickCapture;

function qcSetTab(t) {
  _qcTab = t;
  const s = document.getElementById('qcSend'), i = document.getElementById('qcInbox');
  if (s) s.style.display = t === 'send' ? 'block' : 'none';
  if (i) i.style.display = t === 'inbox' ? 'block' : 'none';
  document.querySelectorAll('#ktPageInbox .btn').forEach(b => { if (/New|Inbox/.test(b.textContent) && b.getAttribute('onclick') && b.getAttribute('onclick').startsWith('qcSetTab')) b.classList.toggle('primary', b.getAttribute('onclick').includes(`'${t}'`)); });
}
window.qcSetTab = qcSetTab;

async function qcAddFiles(input) {
  const isVid = f => /^video\//.test(f.type) || /\.(mov|mp4|m4v|webm|3gp)$/i.test(f.name);
  const files = Array.from(input.files || []).filter(f => isVid(f) || /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp)$/i.test(f.name));
  input.value = '';
  const room = QC_MAX_PHOTOS - _qcFiles.length;
  if (files.length > room) alert(`Up to ${QC_MAX_PHOTOS} photos per capture. Adding the first ${Math.max(0, room)}.`);
  const take = files.slice(0, Math.max(0, room));
  const msg = document.getElementById('qcMsg');
  let bad = 0;
  for (let i = 0; i < take.length; i++) {
    if (msg && take.length > 3) msg.textContent = `Preparing photo ${i + 1} of ${take.length}…`;
    try {
      if (isVid(take[i])) {
        if (take[i].size > 2 * 1024 * 1024 * 1024) { alert(`"${take[i].name}" is over 2 GB. Trim it or send it in parts.`); continue; }
        const ext = (take[i].name.match(/\.(\w+)$/) || [, 'mp4'])[1].toLowerCase();
        _qcFiles.push({ blob: take[i], video: true, ext, type: take[i].type || 'video/' + (ext === 'mov' ? 'quicktime' : ext), name: take[i].name });
      } else { const blob = await qcShrink(take[i]); _qcFiles.push({ blob, url: URL.createObjectURL(blob) }); }
    } catch (e) { bad++; }
    if (i % 10 === 9) qcRenderThumbs();
  }
  if (msg) msg.textContent = bad ? `${bad} photo(s) couldn't be read and were skipped.` : '';
  qcRenderThumbs();
}
// QC_FILES_V1 (Travis 12/22/26): attach documents too (a failed inspection report,
// a permit, a bid). They're filed to the job's Documents and the AI reads PDFs.
const QC_MAX_DOC = 50 * 1024 * 1024;
function qcAddDocs(input) {
  const files = Array.from(input.files || []); input.value = '';
  for (const f of files) {
    if (f.size > QC_MAX_DOC) { alert(`"${f.name}" is over 50 MB.`); continue; }
    const ext = ((f.name.match(/\.(\w+)$/) || [, 'pdf'])[1] || 'pdf').toLowerCase();
    _qcFiles.push({ blob: f, doc: true, ext, type: f.type || (ext === 'pdf' ? 'application/pdf' : 'application/octet-stream'), name: f.name });
  }
  qcRenderThumbs();
}
window.qcAddDocs = qcAddDocs;
const qcCountText = (p, v, d) => [p ? `${p} photo${p === 1 ? '' : 's'}` : '', v ? `${v} video${v === 1 ? '' : 's'}` : '', d ? `${d} file${d === 1 ? '' : 's'}` : ''].filter(Boolean).join(' + ') || 'Nothing';
function qcClearFiles() { _qcFiles.forEach(f => f.url && URL.revokeObjectURL(f.url)); _qcFiles = []; qcRenderThumbs(); }
window.qcClearFiles = qcClearFiles;
window.qcAddFiles = qcAddFiles;
function qcRemoveFile(i) { const f = _qcFiles.splice(i, 1)[0]; if (f && f.url) URL.revokeObjectURL(f.url); qcRenderThumbs(); }
window.qcRemoveFile = qcRemoveFile;
function qcRenderThumbs() {
  const el = document.getElementById('qcThumbs'); if (!el) return;
  const SHOW = 24, more = _qcFiles.length - SHOW;
  el.innerHTML = (_qcFiles.length > 1 ? `<div class="small" style="width:100%;display:flex;justify-content:space-between;align-items:center"><b>${qcCountText(_qcFiles.filter(f => !f.video && !f.doc).length, _qcFiles.filter(f => f.video).length, _qcFiles.filter(f => f.doc).length)} ready</b><button class="btn" style="padding:4px 10px" onclick="qcClearFiles()">Clear all</button></div>` : '') +
  _qcFiles.slice(0, SHOW).map((f, i) => `<div style="position:relative">${f.doc ? `<div title="${qcEsc(f.name)}" style="width:84px;height:120px;border-radius:8px;border:1px solid var(--line);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;font-size:.65rem;text-align:center;padding:4px;overflow:hidden;word-break:break-all"><span style="font-size:1.6rem">📄</span>${qcEsc(f.name.length > 28 ? f.name.slice(0, 25) + '…' : f.name)}</div>` : f.video ? `<div title="${qcEsc(f.name)}" style="width:84px;height:120px;border-radius:8px;border:1px solid var(--line);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;font-size:.7rem;text-align:center;padding:4px;overflow:hidden"><span style="font-size:1.6rem">🎬</span>${(f.blob.size / 1048576).toFixed(0)} MB</div>` : `<img src="${f.url}" alt="Photo ${i + 1}" style="width:84px;height:120px;object-fit:cover;border-radius:8px;border:1px solid var(--line)">`}
    <button aria-label="Remove screenshot" onclick="qcRemoveFile(${i})" style="position:absolute;top:-6px;right:-6px;width:26px;height:26px;border-radius:50%;border:none;background:#ef5350;color:#fff;cursor:pointer">✕</button></div>`).join('') +
  (more > 0 ? `<div style="width:84px;height:120px;border-radius:8px;border:1px dashed var(--line);display:flex;align-items:center;justify-content:center;font-weight:700">+${more} more</div>` : '');
}

function qcToggleMic() {
  const btn = document.getElementById('qcMicBtn'), ta = document.getElementById('qcText');
  if (_qcRec) { _qcRec.stop(); return; }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition; if (!SR) return;
  const rec = new SR(); rec.lang = 'en-US'; rec.continuous = true; rec.interimResults = true;
  const start = ta.value ? ta.value.replace(/\s*$/, ' ') : '';
  let finalText = '';
  rec.onresult = e => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalText += e.results[i][0].transcript + ' ';
      else interim += e.results[i][0].transcript;
    }
    ta.value = start + finalText + interim;
  };
  rec.onerror = e => { if (e.error === 'not-allowed') alert('Allow the microphone for jobsmetrix.com to talk, or tap the 🎙 on your keyboard.'); };
  rec.onend = () => { _qcRec = null; if (btn) { btn.textContent = '🎙 Tap to talk'; btn.classList.remove('primary'); } };
  rec.start(); _qcRec = rec;
  if (btn) { btn.textContent = '⏹ Listening… tap to stop'; btn.classList.add('primary'); }
}
window.qcToggleMic = qcToggleMic;

async function qcSend() {
  if (_qcRec) _qcRec.stop();
  const text = (document.getElementById('qcText')?.value || '').trim();
  const msg = document.getElementById('qcMsg'), btn = document.getElementById('qcSendBtn');
  if (!_qcFiles.length && !text) { alert('Add photos or files, or say what it is about.'); return; }
  if (!text && !confirm('Send without saying what it is about? The office may have to call you.')) return;
  if (_qcFiles.length && (typeof conStorage === 'undefined' || !conStorage)) { msg.textContent = 'Storage is still loading. Try again in a few seconds.'; return; }
  const aSel = document.getElementById('qcAssignee');
  const assigneeEmail = aSel?.value || '';
  const assigneeName = assigneeEmail ? (aSel.options[aSel.selectedIndex].text.split(' · ')[0]) : '';
  localStorage.setItem('qcAssignee', assigneeEmail);
  btn.disabled = true; btn.textContent = 'Sending…'; msg.textContent = '';
  try {
    const ref = qcColl().doc();
    const photoPaths = [], photoUrls = [], videos = [], docs = [];
    // Upload 4 at a time, keeping the original order. Videos are kept separate (the AI reads photos only).
    let done = 0, next = 0;
    const n = _qcFiles.length;
    const worker = async () => {
      while (next < n) {
        const i = next++;
        const f = _qcFiles[i];
        const path = `companies/${currentCompanyId}/jobs/${QC_DOC}/photos/${ref.id}_${String(i + 1).padStart(3, '0')}.${f.video || f.doc ? f.ext : 'jpg'}`;
        let url = null;
        for (let tries = 0; tries < 3 && !url; tries++) { try { url = await uploadToStorage(path, _qcFiles[i].blob); } catch (e) { if (tries === 2) throw new Error(`photo ${i + 1} would not upload (${e.message})`); await new Promise(r => setTimeout(r, 1500)); } }
        if (f.doc) docs.push({ i, url, path, type: f.type, name: f.name, size: f.blob.size });
        else if (f.video) videos.push({ i, url, path, type: f.type, name: f.name, size: f.blob.size });
        else { photoUrls[i] = url; photoPaths[i] = path; }
        done++; btn.textContent = `Uploading ${done} of ${n}…`;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, n) }, worker));
    for (let k = photoUrls.length - 1; k >= 0; k--) if (photoUrls[k] === undefined) { photoUrls.splice(k, 1); photoPaths.splice(k, 1); }
    videos.sort((a, b) => a.i - b.i).forEach(v => delete v.i);
    docs.sort((a, b) => a.i - b.i).forEach(v => delete v.i);
    await ref.set({
      transcript: text.slice(0, 4000), photoPaths, photoUrls, videos, files: docs,
      jobHint: document.getElementById('qcJob')?.value || '',
      assigneeEmail, assigneeName,
      senderEmail: conCurrentUser?.email || '', senderName: (typeof myName === 'function' && myName()) || conCurrentUser?.email || '',
      senderRole: (typeof currentUserRole !== 'undefined' && currentUserRole || ''), status: 'new',
      createdAt: firebase.firestore.FieldValue.serverTimestamp(), createdMs: Date.now(),
    });
    _qcFiles.forEach(f => f.url && URL.revokeObjectURL(f.url)); _qcFiles = [];
    document.getElementById('qcText').value = ''; document.getElementById('qcJob').value = '';
    qcRenderThumbs();
    msg.innerHTML = '✅ Sent. JobsMetrix is reading it now. You can check it in the <a href="#" onclick="qcSetTab(\'inbox\');return false">Inbox</a>.';
  } catch (e) {
    msg.textContent = 'Could not send: ' + e.message;
  }
  btn.disabled = false; btn.textContent = '📨 Send to JobsMetrix';
}
window.qcSend = qcSend;

function qcListen() {
  if (_qcUnsub) { _qcUnsub(); _qcUnsub = null; }
  _qcUnsub = qcColl().orderBy('createdMs', 'desc').limit(40).onSnapshot(snap => {
    _qcItems = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    qcRenderInbox();
  }, err => { const el = document.getElementById('qcInbox'); if (el) el.innerHTML = `<div style="color:#ef5350">Could not load the inbox: ${qcEsc(err.message)}</div>`; });
}

function qcRenderInbox() {
  const el = document.getElementById('qcInbox'); if (!el) return;
  const need = _qcItems.filter(c => QC_PARKED.includes(c.status)).length;
  const badge = document.getElementById('qcNeedCount'); if (badge) badge.textContent = need ? `(${need})` : '';
  if (!_qcItems.length) { el.innerHTML = '<div class="small muted">Nothing here yet. Captures you and your team send show up here.</div>'; return; }
  const jobs = (typeof conJobs !== 'undefined' ? conJobs : []).slice().sort((a, b) => String(b.jobNumber || '').localeCompare(String(a.jobNumber || '')));
  const jobOpts = jobs.map(j => `<option value="${qcEsc(j.id)}">${qcEsc(typeof jobTitle === 'function' ? jobTitle(j) : (j.jobNumber || j.name))}</option>`).join('');
  el.innerHTML = _qcItems.map(c => {
    const [icon, label] = QC_STATUS[c.status] || ['•', c.status];
    const ai = c.ai || {};
    const when = c.createdMs ? new Date(c.createdMs).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    const parked = QC_PARKED.includes(c.status);
    const nf = c.newJobFrom || null;
    return `<div class="kt-card" style="padding:14px;margin-bottom:10px;${parked ? 'border-left:4px solid #f59e0b' : ''}">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <div style="font-weight:700">${icon} ${qcEsc(label)}${c.status === 'filed' && c.jobLabel ? ' → ' + qcEsc(c.jobLabel) : ''}${c.status === 'lead' && c.leadName ? ': ' + qcEsc(c.leadName) : ''}</div>
        <div class="small muted">${qcEsc(c.senderName || '')} · ${qcEsc(when)}</div>
      </div>
      ${ai.summary ? `<div style="margin-top:6px">${qcEsc(ai.summary)}</div>` : ''}
      ${c.transcript ? `<div class="small muted" style="margin-top:6px;white-space:pre-wrap">🎙 "${qcEsc(c.transcript.length > 280 ? c.transcript.slice(0, 277) + '…' : c.transcript)}"</div>` : ''}
      ${(c.files || []).length ? `<div class="small" style="margin-top:6px">📎 ${c.files.map(f => `<a href="${qcEsc(f.url)}" target="_blank" rel="noopener">${qcEsc(f.name || 'File')}</a>`).join(' · ')}</div>` : ''}
      ${(c.videos || []).length ? `<div class="small" style="margin-top:6px">🎬 ${c.videos.map((v, i) => `<a href="${qcEsc(v.url)}" target="_blank" rel="noopener">Video ${i + 1}</a>`).join(' · ')}</div>` : ''}
      ${(c.photoUrls || []).length ? `<div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">${c.photoUrls.length > 12 ? `<div class="small muted" style="width:100%">📷 ${c.photoUrls.length} photos${c.status === 'filed' ? (c.filedTo === 'lead' ? ' · on the lead' : ' · in the job\'s Photos') : ''}</div>` : ''}${c.photoUrls.slice(0, 12).map((u, i) => `<a href="${qcEsc(u)}" target="_blank" rel="noopener"><img src="${qcEsc(u)}" alt="Screenshot ${i + 1}" style="width:56px;height:80px;object-fit:cover;border-radius:6px;border:1px solid var(--line)"></a>`).join('')}</div>` : ''}
      ${ai.questions && ai.questions.length ? `<div class="small" style="margin-top:8px;color:#f59e0b">❓ Still needed: ${ai.questions.map(qcEsc).join(' · ')}</div>` : ''}
      ${c.status === 'error' ? `<div class="small" style="margin-top:6px;color:#ef5350">${qcEsc(c.error || '')}</div>` : ''}
      ${parked ? `<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:center">
        ${ai.reason ? `<div class="small muted" style="width:100%">AI: ${qcEsc(ai.reason)}</div>` : ''}
        ${nf ? `<div class="small" style="width:100%">Same customer as ${qcEsc(nf.label)}, but that job is closed. <button class="btn primary" onclick="qcNewJob('${c.id}')">➕ Create new job at ${qcEsc(nf.address || 'this address')}</button><div class="small muted" style="margin-top:4px">After you save the new job, pick it below and tap File it.</div></div>` : ''}
        <select id="qcPick_${c.id}" style="flex:1;min-width:200px;padding:8px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text)"><option value="">Pick the job or lead…</option>${jobOpts}</select>
        <button class="btn primary" onclick="qcFileTo('${c.id}')">File it</button>
        ${typeof mtFromCapture === 'function' ? `<button class="btn" onclick="mtFromCapture('${c.id}')">🔧 Make it a service call</button>` : ''}
        ${c.status === 'lead' && c.leadId ? `<button class="btn" onclick="qcToLead('${c.id}','${c.leadId}',this)">🎯 Put it on lead ${qcEsc(c.leadName || '')}</button>` : ''}
        ${nf ? '' : `<div style="width:100%;border-top:1px solid var(--line);padding-top:10px;margin-top:2px">
          <div class="small" style="font-weight:700;margin-bottom:6px">Or it's a new lead: create it and put ${((c.photoUrls || []).length + (c.videos || []).length) ? 'these ' + qcCountText((c.photoUrls || []).length, (c.videos || []).length) + ' in its Photos' : 'this note on it'}</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px">
            ${['name', 'phone', 'email', 'address'].map(k => `<input id="qcNL_${k}_${c.id}" placeholder="${k === 'name' ? 'Customer name' : k[0].toUpperCase() + k.slice(1)}" value="${qcEsc((ai.contact && ai.contact[k]) || (k === 'name' ? c.leadName || '' : ''))}" style="padding:8px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text)">`).join('')}
          </div>
          <label class="small" style="display:flex;gap:6px;align-items:center;margin-top:8px"><input type="checkbox" id="qcNL_hip_${c.id}" ${ai.hipshot ? 'checked' : ''}> 🎯 This is a hipshot (investor property)</label>
          <button class="btn" style="margin-top:8px" onclick="qcNewLead('${c.id}', this)">➕ Create new lead + add photos</button></div>`}</div>` : ''}
      ${c.status === 'filed' && c.filedTo === 'lead' && c.leadId ? `<div style="margin-top:8px"><button class="btn" onclick="ktNav('leads', document.querySelector('.kt-nav-item[onclick*=&quot;leads&quot;]'));setTimeout(()=>window.klOpenLead&&klOpenLead('${c.leadId}'),600)">🎯 Open the lead</button></div>` : ''}
      ${c.status === 'filed' ? `<details style="margin-top:8px"><summary class="small muted" style="cursor:pointer">Wrong job? Move it</summary>
        <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap"><select id="qcPick_${c.id}" style="flex:1;min-width:200px;padding:8px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text)"><option value="">Pick the right job…</option>${jobOpts}</select>
        <button class="btn" onclick="qcFileTo('${c.id}')">Move note + to-dos</button></div></details>` : ''}
      ${parked ? `<div style="margin-top:8px"><button class="btn" onclick="qcDismiss('${c.id}')">✓ Clear it (nothing to file)</button></div>` : ''}
    </div>`;
  }).join('');
}

async function qcFileTo(capId) {
  const jobId = document.getElementById('qcPick_' + capId)?.value;
  if (!jobId) { alert('Pick the job first.'); return; }
  try {
    await ((typeof conFunctions !== 'undefined' && conFunctions) || firebase.functions()).httpsCallable('quickCaptureFile')({ captureId: capId, jobId });
  } catch (e) { alert('Could not file it: ' + e.message); }
}
window.qcFileTo = qcFileTo;
// QC_DISMISS_V1 (Travis 12/31/26): a parked capture that isn't a job (a vendor, an old error) can be cleared,
// so it stops counting on the badge. Nothing is deleted.
async function qcDismiss(capId) {
  try {
    await qcColl().doc(capId).update({ status: 'dismissed', dismissedMs: Date.now(), dismissedBy: (typeof conCurrentUser !== 'undefined' && conCurrentUser && conCurrentUser.email) || '' });
  } catch (e) { alert('Could not clear it: ' + e.message); }
}
window.qcDismiss = qcDismiss;

function qcNewJob(capId) {
  const c = _qcItems.find(x => x.id === capId); const nf = c && c.newJobFrom; if (!nf) return;
  if (typeof prefillNewJobForCustomerData !== 'function') { alert('Open Jobs and add the new job, then come back and file it.'); return; }
  prefillNewJobForCustomerData({ name: nf.client, phone: nf.phone, email: nf.email, address: nf.address });
}
window.qcNewJob = qcNewJob;

// QC_PHOTOS_V2: a parked capture that's a brand-new customer becomes a New Lead job, and is filed to it
// (note + to-dos, and every photo goes into that lead's Photos section).
// QC_LEADS_V1 (12/14/26): sales lives in Leads until the deposit is paid, so a new customer
// from Quick Capture becomes a lead (photos attached), not a job.
async function qcNewLead(capId, btn) {
  const c = _qcItems.find(x => x.id === capId); if (!c) return;
  const v = k => (document.getElementById(`qcNL_${k}_${capId}`)?.value || '').trim();
  const contact = { name: v('name'), phone: v('phone'), email: v('email'), address: v('address') };
  if (!contact.name && !contact.address) { alert('Add at least the customer name or the address.'); return; }
  btn.disabled = true; btn.textContent = 'Creating lead…';
  try {
    await ((typeof conFunctions !== 'undefined' && conFunctions) || firebase.functions()).httpsCallable('quickCaptureToLead')({ captureId: capId, contact, hipshot: !!(document.getElementById('qcNL_hip_' + capId) || {}).checked });
    btn.textContent = '✅ Lead created (see Leads)';
  } catch (e) { alert('Could not create the lead: ' + e.message); btn.disabled = false; btn.textContent = '➕ Create new lead + add photos'; }
}
window.qcNewLead = qcNewLead;
async function qcToLead(capId, leadId, btn) {
  btn.disabled = true; btn.textContent = 'Filing…';
  try { await ((typeof conFunctions !== 'undefined' && conFunctions) || firebase.functions()).httpsCallable('quickCaptureToLead')({ captureId: capId, leadId }); btn.textContent = '✅ On the lead'; }
  catch (e) { alert('Could not file it: ' + e.message); btn.disabled = false; btn.textContent = '🎯 Put it on the lead'; }
}
window.qcToLead = qcToLead;

// Badge on the Quick Capture menu item: items waiting on a person, plus new
// captures from teammates since you last opened the page.
function qcUpdateBadge() {
  const btn = document.querySelector('.kt-nav-item[onclick*="\'todos\'"]'); if (!btn) return; // QC_IN_TODOS_V1
  const seen = Number(localStorage.getItem('qcLastSeen') || 0);
  const me = (typeof conCurrentUser !== 'undefined' && conCurrentUser && conCurrentUser.email || '').toLowerCase();
  const n = _qcBadgeItems.filter(c => QC_PARKED.includes(c.status) || ((c.createdMs || 0) > seen && String(c.senderEmail || '').toLowerCase() !== me)).length;
  let b = btn.querySelector('.qc-badge');
  if (!b) { b = document.createElement('span'); b.className = 'qc-badge'; b.style.cssText = 'margin-left:auto;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:#ef4444;color:#fff;font-size:.72rem;font-weight:800;display:none;align-items:center;justify-content:center'; btn.appendChild(b); }
  b.textContent = n > 9 ? '9+' : String(n); b.style.display = n ? 'inline-flex' : 'none';
  b.setAttribute('aria-label', n + ' Quick Capture item' + (n === 1 ? '' : 's') + ' need attention');
}
function qcBadgeWatch() {
  if (_qcBadgeUnsub) return;
  if (typeof currentCompanyId === 'undefined' || !currentCompanyId || typeof conDb === 'undefined' || !conDb) return;
  if (typeof isJTXDCompany === 'function' && !isJTXDCompany()) return;
  _qcBadgeUnsub = qcColl().orderBy('createdMs', 'desc').limit(30).onSnapshot(snap => {
    _qcBadgeItems = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    if (document.getElementById('ktPageInbox') && document.getElementById('ktPageInbox').offsetParent) localStorage.setItem('qcLastSeen', String(Date.now()));
    qcUpdateBadge();
  }, () => {});
}
setInterval(qcBadgeWatch, 3000);
