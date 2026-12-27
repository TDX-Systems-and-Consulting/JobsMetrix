// JAXED_TODO_V1 (Travis 12/27/26): the one thing Jaxed may add to JobsMetrix: a to-do
// on the user's own list (the DayMetrix Morning Screen). Jaxed's server can only read
// JobsMetrix; this door is its single way in, and it checks everything again here:
//   - the caller is Jaxed's own server (Google vouches for it; there is no password to leak),
//   - the person really is on that company's team right now,
//   - the to-do goes only to that same person, and only one per id.
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { OAuth2Client } = require('google-auth-library');

const DOOR = 'https://us-central1-kytrac-72d91.cloudfunctions.net/jaxedAddTodo';
const JAXED_SERVER = '395144178352-compute@developer.gserviceaccount.com';
const google = new OAuth2Client();

async function fromJaxed(req, verify) {
  const m = String(req.get('authorization') || '').match(/^Bearer (.+)$/);
  if (!m) return false;
  try { const p = await verify(m[1]); return !!p && p.email_verified === true && p.email === JAXED_SERVER; } catch (e) { return false; }
}
const verifyPass = async (t) => (await google.verifyIdToken({ idToken: t, audience: DOOR })).getPayload();

async function handle(req, res, verify = verifyPass) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await fromJaxed(req, verify))) return res.status(403).json({ error: 'Not allowed.' });
  const b = req.body || {}, S = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const companyId = S(b.companyId, 80), email = S(b.email, 200).toLowerCase(), id = S(b.id, 40), text = S(b.text, 300), dueDate = S(b.dueDate, 10);
  if (!/^[\w-]+$/.test(companyId) || !email || !/^[a-f0-9]{24}$/.test(id) || !text || (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate))) return res.status(400).json({ error: 'That to-do is missing something.' });
  try {
    const ref = admin.firestore().collection('companies').doc(companyId), co = await ref.get();
    if (!co.exists) return res.status(403).json({ error: 'Not allowed.' });
    const team = await ref.collection('settings').doc('team').get(), member = team.exists ? (team.data().members || {})[email.replace(/\./g, '_')] : null;
    const owner = String(co.data().ownerEmail || '').toLowerCase() === email;
    if (!owner && !(member && (co.data().memberEmails || []).includes(email))) return res.status(403).json({ error: 'That person is not on this company\'s team.' });
    const name = (member && member.name) || email;
    try {
      await ref.collection('todos').doc('jaxed_' + id).create({ text, dueDate, priority: b.priority === 'high' ? 'high' : 'normal', assignee: email, assigneeName: name, done: false,
        companyId, createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: email, createdByName: `${S(b.bot, 60) || 'Jaxed'} (Jaxed)`, source: 'jaxed' });
    } catch (e) { if (e.code === 6 || /already exists/i.test(e.message)) return res.status(200).json({ ok: true, already: true }); throw e; }
    return res.status(200).json({ ok: true });
  } catch (e) { console.error('jaxedAddTodo failed:', e.message); return res.status(500).json({ error: 'JobsMetrix could not save it. Try again.' }); }
}
exports.jaxedAddTodo = functions.runWith({ maxInstances: 5 }).https.onRequest((req, res) => handle(req, res));
Object.defineProperty(exports, '_handle', { value: handle, enumerable: false }); // for tests only; not deployed
