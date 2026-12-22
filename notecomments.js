// ============================================================
// NOTE_COMMENTS_V1 (Travis 12/22/26): open a note and leave comments.
// Notes stay locked once saved (the paper trail never changes); comments are
// a thread under each note. They live in the job's own folder
// (jobs/{jobId}/noteComments, one doc per comment with its noteId), which
// every team member can already write to.
// The note's author and anyone @tagged in a comment get a to-do.
// ============================================================
(function () {
  const e = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
  const cColl = jobId => coll('jobs').doc(jobId).collection('noteComments');
  const _open = new Set();
  const _counts = {}; // `${jobId}|${noteId}` -> number

  // A comment button + thread slot for one note card.
  function ncSlot(jobId, noteId) {
    const k = `${jobId}|${noteId}`;
    const n = _counts[k];
    return `<div class="nc-slot" data-job="${e(jobId)}" data-note="${e(noteId)}" onclick="event.stopPropagation()" style="margin-top:10px">
      <button class="btn" style="padding:4px 12px;font-size:.78rem" onclick="ncToggle('${e(jobId)}','${e(noteId)}')">💬 ${n ? `${n} comment${n === 1 ? '' : 's'}` : 'Comment'}</button>
      <div class="nc-thread" style="display:${_open.has(k) ? 'block' : 'none'}"></div>
    </div>`;
  }

  // Load comment counts for every note on one job (one read), then refresh the buttons.
  async function ncCountJob(jobId) {
    try {
      const s = await cColl(jobId).get();
      const c = {};
      s.forEach(d => { const x = d.data(); if (x.noteId) c[x.noteId] = (c[x.noteId] || 0) + 1; });
      document.querySelectorAll(`.nc-slot[data-job="${CSS.escape(jobId)}"]`).forEach(el => {
        const nid = el.dataset.note, n = c[nid] || 0;
        _counts[`${jobId}|${nid}`] = n;
        const b = el.querySelector('button');
        if (b) b.textContent = `💬 ${n ? `${n} comment${n === 1 ? '' : 's'}` : 'Comment'}`;
      });
    } catch (err) { /* counts are a nicety */ }
  }

  function slotEl(jobId, noteId) {
    return document.querySelector(`.nc-slot[data-job="${CSS.escape(jobId)}"][data-note="${CSS.escape(noteId)}"]`);
  }

  async function ncToggle(jobId, noteId) {
    const k = `${jobId}|${noteId}`;
    const slot = slotEl(jobId, noteId); if (!slot) return;
    const th = slot.querySelector('.nc-thread');
    if (_open.has(k)) { _open.delete(k); th.style.display = 'none'; return; }
    _open.add(k); th.style.display = 'block';
    await ncRender(jobId, noteId);
  }

  async function ncRender(jobId, noteId) {
    const slot = slotEl(jobId, noteId); if (!slot) return;
    const th = slot.querySelector('.nc-thread');
    th.innerHTML = '<div class="small muted" style="padding:6px 0">Loading comments…</div>';
    let list = [];
    try {
      const s = await cColl(jobId).where('noteId', '==', noteId).get();
      list = s.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.createdMs || 0) - (b.createdMs || 0));
    } catch (err) { th.innerHTML = `<div class="small" style="color:#ef5350">Could not load comments: ${e(err.message)}</div>`; return; }
    _counts[`${jobId}|${noteId}`] = list.length;
    const b = slot.querySelector('button'); if (b) b.textContent = `💬 ${list.length ? `${list.length} comment${list.length === 1 ? '' : 's'}` : 'Comment'}`;
    const me = (conCurrentUser?.email || '').toLowerCase();
    const canDel = c => (c.authorEmail || '').toLowerCase() === me || currentUserRole === 'Owner' || window._hasFullAccess;
    th.innerHTML = `<div style="border-left:3px solid var(--line);margin:8px 0 0 6px;padding-left:12px">
      ${list.map(c => {
        const ts = c.createdMs ? new Date(c.createdMs) : null;
        const when = ts ? ts.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
        return `<div style="padding:8px 0;border-bottom:1px solid rgba(110,145,210,.08)">
          <div style="display:flex;justify-content:space-between;gap:8px"><div style="font-size:.78rem"><b>${e(c.authorName || c.authorEmail || 'Someone')}</b> <span class="muted">· ${e(when)}</span></div>
          ${canDel(c) ? `<button title="Delete comment" onclick="ncDelete('${e(jobId)}','${e(noteId)}','${e(c.id)}')" style="background:none;border:none;color:var(--muted);cursor:pointer">✕</button>` : ''}</div>
          <div style="font-size:.86rem;white-space:pre-wrap;word-break:break-word;margin-top:2px">${e(c.text).replace(/(^|\s)(@[A-Za-z][\w'-]*)/g, '$1<span style="color:#f59e0b;font-weight:700">$2</span>')}</div>
        </div>`;
      }).join('') || '<div class="small muted" style="padding:4px 0">No comments yet.</div>'}
      <div style="display:flex;gap:8px;margin-top:8px;align-items:flex-end">
        <textarea id="ncText_${e(noteId)}" rows="2" placeholder="Add a comment… type @ to tag someone" style="flex:1;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text);font-size:.86rem;resize:vertical"></textarea>
        <button class="btn-amber" style="padding:8px 14px;font-weight:700" onclick="ncPost('${e(jobId)}','${e(noteId)}',this)">Post</button>
      </div></div>`;
  }

  async function ncPost(jobId, noteId, btn) {
    const ta = document.getElementById('ncText_' + noteId);
    const text = (ta?.value || '').trim();
    if (!text) { ta && ta.focus(); return; }
    btn.disabled = true; btn.textContent = 'Posting…';
    const who = (typeof myName === 'function' && myName()) || conCurrentUser?.email || '';
    try {
      // The note's author hears about it, plus anyone @tagged.
      let note = {};
      try { const n = await coll('jobs').doc(jobId).collection('jobNotes').doc(noteId).get(); note = n.exists ? n.data() : {}; } catch (err) {}
      const tagged = typeof noteNotifyMentions === 'function' ? await noteNotifyMentions(text, jobId, note.category || '').catch(() => []) : [];
      await cColl(jobId).add({ noteId, text: text.slice(0, 4000), mentions: tagged, authorEmail: conCurrentUser?.email || '', authorName: who,
        companyId: currentCompanyId, createdAt: firebase.firestore.FieldValue.serverTimestamp(), createdMs: Date.now() });
      const author = (note.authorEmail || '').toLowerCase(), me = (conCurrentUser?.email || '').toLowerCase();
      if (author && author !== me && !tagged.some(t => (t.email || '').toLowerCase() === author)) {
        const job = (typeof conJobs !== 'undefined' ? conJobs : []).find(j => j.id === jobId) || {};
        const label = typeof jobTitle === 'function' ? jobTitle(job) : (job.name || 'a job');
        coll('todos').add({ text: `💬 ${who} commented on your note on ${label}: ${text.length > 140 ? text.slice(0, 137) + '…' : text}`, priority: 'normal', dueDate: '',
          jobId, jobName: job.name || '', assignee: note.authorEmail, assigneeName: String(note.authorName || note.authorEmail).replace(/\s*\(Quick Capture\)$/, ''), done: false, source: 'note_comment',
          createdAt: firebase.firestore.FieldValue.serverTimestamp(), createdBy: conCurrentUser?.email || '', createdByName: who }).catch(() => {});
      }
      await ncRender(jobId, noteId);
    } catch (err) { alert('Could not post the comment: ' + err.message); btn.disabled = false; btn.textContent = 'Post'; }
  }

  async function ncDelete(jobId, noteId, id) {
    if (!confirm('Delete this comment?')) return;
    try { await cColl(jobId).doc(id).delete(); await ncRender(jobId, noteId); } catch (err) { alert('Could not delete: ' + err.message); }
  }

  // Photos and files that came with a note (Quick Capture notes carry them).
  function ncAttachments(n) {
    const photos = (n.photoUrls || []).slice(0, 12);
    const files = n.files || [];
    if (!photos.length && !files.length) return '';
    return `<div style="margin-top:8px" onclick="event.stopPropagation()">
      ${photos.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap">${photos.map((u, i) => `<a href="${e(u)}" target="_blank" rel="noopener"><img src="${e(u)}" alt="Photo ${i + 1}" style="width:56px;height:56px;object-fit:cover;border-radius:6px;border:1px solid var(--line)"></a>`).join('')}${(n.photoCount || 0) > photos.length ? `<span class="small muted" style="align-self:center">+${n.photoCount - photos.length} more in Photos</span>` : ''}</div>` : ''}
      ${files.length ? `<div class="small" style="margin-top:6px">📎 ${files.map(f => `<a href="${e(f.url)}" target="_blank" rel="noopener">${e(f.name || 'File')}</a>`).join(' · ')}</div>` : ''}
    </div>`;
  }

  window.ncSlot = ncSlot;
  window.ncCountJob = ncCountJob;
  window.ncToggle = ncToggle;
  window.ncPost = ncPost;
  window.ncDelete = ncDelete;
  window.ncAttachments = ncAttachments;
})();
