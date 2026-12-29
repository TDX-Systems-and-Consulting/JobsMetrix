// PHOTO_EST_V1 (Travis 12/28/26): Jason's photos + spoken walkthrough -> the
// answers to JobsMetrix's own room questions. The AI only decides SCOPE
// (which questions are yes, quantities from Jason's room sizes, grades).
// It never sets a price: the app prices every answer from the catalog.
'use strict';
const PE_PHOTO_MODEL = 'claude-sonnet-5-5';
const PE_SCOPE_MODEL = 'claude-opus-5-5';
const PE_BATCH = 20;

async function peClaude(apiKey, model, content, maxTokens) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
  return (j.content || []).map(b => b.text || '').join('');
}
function peJson(txt, open, close) {
  const a = txt.indexOf(open), b = txt.lastIndexOf(close);
  if (a < 0 || b < a) return null;
  try { return JSON.parse(txt.slice(a, b + 1)); } catch (e) { return null; }
}

// Step 1: describe what each photo shows, in batches.
async function pePhotoNotes(apiKey, images, description, startIdx) {
  const content = [{ type: 'text', text: `You are helping a St. Louis renovation contractor (JTXD Contracting) write an estimate. These are walkthrough photos ${startIdx + 1} to ${startIdx + images.length} of a house. The estimator's spoken walkthrough is:\n"""${description}"""\n\nFor EACH photo, in order, say what room it most likely is and what renovation work it shows is needed, with counts you can see (windows, doors, outlets, light fixtures, cabinets, toilets, vanities, tubs, etc.) and the condition. Only describe what is visible; say "unclear" when you can't tell.\nReturn ONLY a JSON array: [{"photo": ${startIdx + 1}, "room": "...", "sees": "...", "work": "...", "counts": "..."}]` }];
  images.forEach((img, i) => {
    content.push({ type: 'text', text: `Photo ${startIdx + i + 1}:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img } });
  });
  const txt = await peClaude(apiKey, PE_PHOTO_MODEL, content, 4000);
  const arr = peJson(txt, '[', ']');
  return Array.isArray(arr) ? arr : [{ photo: startIdx + 1, room: 'unclear', sees: txt.slice(0, 1500) }];
}

// Step 2: turn the walkthrough + photo notes into answers for the app's room questions.
async function peScope(apiKey, description, notes, schema, pdfs) {
  const text = `You are building a renovation estimate for JTXD Contracting (St. Louis). You will answer the app's own estimating questions for each room. The app prices every answer from its catalog: you NEVER give prices or dollar amounts.

ESTIMATOR'S SPOKEN WALKTHROUGH (most important; it decides the scope, and it includes room sizes):
"""${description || '(see the attached PDF notes)'}"""
${pdfs && pdfs.length ? 'The estimator\'s walkthrough notes are ALSO attached as PDF document(s) above. Treat them exactly like the spoken walkthrough: they decide the scope and room sizes.' : ''}

PHOTO NOTES (what each photo shows):
${JSON.stringify(notes)}

THE APP'S QUESTIONS (JSON). "rooms" maps each room the app knows to a question flow. Flow "bath" and "kitchen" are lists of categories with questions keyed by "key". Walkthrough flows ("walk_*") are categories with a yes/no gate and yes/no steps; a step may ask a quantity (qty.key), a choice (select.key) or shared quantities (needs).
${JSON.stringify(schema)}

RULES
- Only include rooms that have work. Use the app's room names exactly (e.g. "Bedroom 1", "Full bath 1", "Kitchen", "Living room", "Global", "Exterior", "Mechanicals", "Basement"). More than one bathroom: "Full bath 1", "Full bath 2", "Half bath".
- Scope comes from the walkthrough first, then the photos. Do not add work nobody mentioned and the photos don't clearly show.
- Quantities: work them out from the room sizes said. Floor or ceiling sq ft = length x width. Wall paint or drywall sq ft = 2 x (length + width) x 8 ft wall height, minus about 20 sq ft per door and 15 per window. Linear feet of baseboard = 2 x (length + width) minus 3 ft per door. Round to whole numbers. Say in "assumptions" how you got each number.
- When a quantity isn't said, estimate it from the room size and the photos instead of leaving it 0, and list it in "needs" as "estimated, confirm". Kitchen without a layout: cabinet linear feet ≈ the length of the walls with cabinets in the photos (a 12x14 kitchen with an L layout ≈ 20-24 LF of base cabinets); countertop sq ft ≈ base cabinet LF x 2.1. Count windows, doors, outlets and fixtures from the photos when not said.
- Leave a quantity 0 only when there is truly nothing to go on, and list it in "needs".
- Questions whose qty is money (qty.money true): answer the step yes if the work is needed, but never give the amount; list it in "needs" as a price to enter.
- Grades: use what was said; if nothing was said use "Contractor Grade" for rentals and "Design Grade" for flips; say which you assumed.
- Every room is estimated on its own. Don't put whole-house flooring or paint in one room.
- For bath/kitchen flows: "answers" maps question key -> value (a number, or one of the options exactly). "skip" lists category ids with no work in that room.
- For walk flows: "cats" = category ids answered yes, "steps" = step ids answered yes, "values" = { qty.key / select.key / needs key: value }.

Return ONLY JSON:
{"summary":"one or two sentences on the whole job","rooms":[{"room":"Kitchen","flow":"kitchen","size":"12x14","answers":{},"skip":[],"cats":[],"steps":[],"values":{},"assumptions":["..."],"needs":["..."],"photos":[3,4,5]}],"questions":["things the estimator must confirm"]}`;
  const content = (pdfs || []).map(b => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b } })).concat([{ type: 'text', text }]);
  const txt = await peClaude(apiKey, PE_SCOPE_MODEL, content, 16000);
  const out = peJson(txt, '{', '}');
  if (!out || !Array.isArray(out.rooms)) throw new Error('The AI did not return a usable scope.');
  return out;
}

async function peRun(admin, snap, apiKey) {
  const ref = snap.ref, data = snap.data() || {};
  const set = p => ref.update({ ...p, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  const paths = (data.photoPaths || []).slice(0, 300);
  const description = String(data.description || '').slice(0, 20000);
  let schema; try { schema = JSON.parse(data.schema || '{}'); } catch (e) { schema = {}; }
  const notePaths = (data.notes || []).map(n => n && n.path).filter(Boolean).slice(0, 5);
  if (!description && !paths.length && !notePaths.length) { await set({ status: 'error', error: 'No photos or description.' }); return; }
  const bucket = admin.storage().bucket();
  const pdfs = await Promise.all(notePaths.map(p => bucket.file(p).download().then(([b]) => b.toString('base64')).catch(() => null))).then(a => a.filter(Boolean));
  // Read the PDF notes once into plain text, so the photo step knows the rooms too.
  let walk = description;
  if (pdfs.length) {
    await set({ status: 'reading', progress: 'Reading the walkthrough notes' });
    try {
      const t = await peClaude(apiKey, PE_PHOTO_MODEL, pdfs.map(b => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b } }))
        .concat([{ type: 'text', text: 'These are a contractor\'s walkthrough notes for a renovation. Write out everything they say about each room: its size, its condition and the work to be done. Keep every number. Plain text only.' }]), 6000);
      walk = (description ? description + '\n\n' : '') + 'From the attached notes:\n' + t.slice(0, 20000);
    } catch (x) { console.warn('pdf read', x.message); }
  }
  const notes = [];
  await set({ status: 'reading', progress: `Reading photos 0 of ${paths.length}` });
  const batches = [];
  for (let i = 0; i < paths.length; i += PE_BATCH) batches.push(i);
  let done = 0;
  const work = async start => {
    const imgs = await Promise.all(paths.slice(start, start + PE_BATCH).map(p => bucket.file(p).download().then(([b]) => b.toString('base64'))));
    const n = await pePhotoNotes(apiKey, imgs, walk, start);
    notes.push(...n);
    done += imgs.length;
    await set({ progress: `Reading photos ${done} of ${paths.length}` });
  };
  for (let i = 0; i < batches.length; i += 4) await Promise.all(batches.slice(i, i + 4).map(work));
  notes.sort((a, b) => (a.photo || 0) - (b.photo || 0));
  await set({ status: 'scoping', progress: 'Writing the scope room by room', photoNotes: JSON.stringify(notes).slice(0, 700000) });
  const scope = await peScope(apiKey, walk, notes, schema, pdfs);
  await set({ status: 'ready', progress: 'Ready', result: JSON.stringify(scope).slice(0, 700000) });
}
module.exports = { peRun };
