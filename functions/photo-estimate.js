// PHOTO_EST_V1 (Travis 12/28/26): Jason's photos + spoken walkthrough -> the
// answers to JobsMetrix's own room questions. The AI only decides SCOPE
// (which questions are yes, quantities from Jason's room sizes, grades).
// It never sets a price: the app prices every answer from the catalog.
'use strict';
const PE_PHOTO_MODEL = 'claude-sonnet-5-5';
const PE_SCOPE_MODEL = 'claude-opus-5-5';
const PE_BATCH = 10; // PE_ROOMS_V2: small batches so every photo gets its note

async function peClaude(apiKey, model, content, maxTokens) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
  const out = (j.content || []).map(b => b.text || '').join('');
  if (j.stop_reason === 'max_tokens') console.warn('peClaude cut off at', maxTokens, 'tokens');
  return out;
}
function peJson(txt, open, close) {
  const a = txt.indexOf(open), b = txt.lastIndexOf(close);
  if (a < 0 || b < a) return null;
  try { return JSON.parse(txt.slice(a, b + 1)); } catch (e) {}
  // Salvage a cut-off array: keep every complete {...} item.
  if (open === '[') {
    const items = []; let depth = 0, st = -1, inStr = false, esc = false;
    for (let i = a + 1; i < txt.length; i++) { const c = txt[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === '{') { if (!depth) st = i; depth++; } else if (c === '}') { depth--; if (!depth && st >= 0) { try { items.push(JSON.parse(txt.slice(st, i + 1))); } catch (x) {} st = -1; } } }
    return items.length ? items : null;
  }
  return null;
}

// Step 1: describe what each photo shows, in batches.
async function pePhotoNotes(apiKey, images, description, startIdx) {
  const content = [{ type: 'text', text: `You are helping a St. Louis renovation contractor (JTXD Contracting) write an estimate. These are walkthrough photos ${startIdx + 1} to ${startIdx + images.length} of a house. The estimator's spoken walkthrough is:\n"""${description}"""\n\nFor EACH photo, in order, say what room it most likely is and what renovation work it shows is needed, with counts you can see (windows, doors, outlets, light fixtures, cabinets, toilets, vanities, tubs, etc.) and the condition. Only describe what is visible; say "unclear" when you can't tell.\nKeep each field short (under 25 words). Return ONLY a JSON array: [{"photo": ${startIdx + 1}, "room": "...", "work": "...", "counts": "..."}]` }];
  images.forEach((img, i) => {
    content.push({ type: 'text', text: `Photo ${startIdx + i + 1}:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img } });
  });
  const txt = await peClaude(apiKey, PE_PHOTO_MODEL, content, 6000);
  const arr = peJson(txt, '[', ']');
  return Array.isArray(arr) ? arr : [{ photo: startIdx + 1, room: 'unclear', sees: txt.slice(0, 1500) }];
}

// Step 2 (PE_ROOMS_V2): first list the rooms, then answer each room's questions in its own call,
// so no single answer is long enough to be cut off.
const PE_RULES = `RULES
- Scope comes from the walkthrough first, then the photos. Do not add work nobody mentioned and the photos don't clearly show.
- Quantities from the room sizes said. Floor or ceiling sq ft = length x width. Drywall sq ft = 2 x (length + width) x 8 ft, minus about 20 sq ft per door and 15 per window. Baseboard linear feet = 2 x (length + width) minus 3 ft per door. Round to whole numbers and say in "assumptions" how you got each number.
- PAINT (PE_PAINT_FLOOR_V1, Travis 1/2/27): JTXD prices paint by the room's FLOOR size. Every paint quantity (walls and ceiling, 1 coat or 2 coats) = length x width of the room, never wall or ceiling surface area. A 11'6" x 17'7" living room = 202 sq ft of paint. Only paint what the walkthrough says: "floors only" or "floor and concrete walls" means a small amount (about the floor size at most; never walls and ceiling of the whole room); "paint the staircase" means the stairs only (about 30 sq ft); a small patch like "not even 100 sq ft" means that number. A room the walkthrough does not say to paint gets no paint.
- A half bath gets no tub, shower, surround or shower valve unless the walkthrough clearly says to add one; only vanity, toilet, mirror, light and what was said.
- When a quantity isn't said, estimate it from the room size and the photos instead of leaving it 0, and list it in "needs" as "estimated, confirm". Kitchen without a layout: cabinet linear feet = the walls with cabinets in the photos (a 12x14 L kitchen is about 20-24 LF of base cabinets); countertop sq ft = base cabinet LF x 2.1. Count windows, doors, outlets and fixtures from the photos when not said.
- Questions whose qty is money (qty.money true): answer the step yes if the work is needed but never give the amount; list it in "needs" as a price to enter.
- Grades: use what was said; if nothing was said use "Contractor Grade" for rentals and "Design Grade" for flips; say which you assumed.
- Every room is estimated on its own: price this room's own flooring, baseboard, paint, drywall and trim from this room's size. Never put whole-house work here, and never repeat work that belongs to Exterior, Mechanicals or Global (roof, HVAC, water heater, panel, septic, dumpster, permits).
- You NEVER give prices or dollar amounts. Keep assumptions and needs short (under 20 words each, at most 6 each).`;

async function peRoomList(apiKey, description, notes, schema, opts) {
  const text = `You are planning a renovation estimate for JTXD Contracting (St. Louis).

ESTIMATOR'S WALKTHROUGH (decides the scope; includes room sizes):
"""${description}"""

PHOTO NOTES: ${JSON.stringify(notes)}

The app's room names and which question set each uses: ${JSON.stringify(schema.rooms || {})}

List every room or area that has work. Use the app's room names exactly where one fits ("Kitchen", "Living room", "Bedroom 1", "Full bath 1", "Half bath", "Global", "Exterior", "Mechanicals", "Basement"...). Rooms the app doesn't name (office, dining, closet, sunroom, bedroom 6...): give your own name and the closest question set ("walk_..." of a similar room). Every room is estimated on its own (Travis's rule): flooring, baseboard, paint, drywall, trim and lighting are ALWAYS priced inside each room with that room's own size, never as one whole-house line. ${opts && opts.jobStandards ? '"Global" is for items that belong to no room AND are not already in JTXD\'s Job Standards. Job Standards already prices the dumpster, trash-out labor, final clean, job setup and the permit, so NEVER list those under Global (that double-charged Cannonbury). Use Global only for things like hauling off a car or tree removal; if the walkthrough calls for a heavy trash-out, add a question: "Heavy trash-out: raise Job Standards trash-out hours to about N".' : '"Global" holds only items that belong to no room: dumpster, trash-out, permits, final clean.'} Roof, siding, gutters and exterior paint go under Exterior; HVAC, water heater, electrical panel, plumbing main and septic go under Mechanicals, once, and are not repeated in a utility or laundry room.
Return ONLY JSON: {"summary":"one or two sentences","rooms":[{"room":"Kitchen","flow":"kitchen","size":"12x14","work":"under 12 words"}],"questions":["things the estimator must confirm, at most 10"]}`;
  const parse = t => { let o = peJson(t, '{', '}'); if (o && Array.isArray(o.rooms)) return o;
    const k = t.indexOf('"rooms"'); const rooms = k >= 0 ? peJson(t.slice(k), '[', ']') : null; // salvage a cut-off answer
    if (Array.isArray(rooms) && rooms.length) { const sm = /"summary"\s*:\s*"([^"]*)"/.exec(t); return { summary: sm ? sm[1] : '', rooms, questions: [] }; }
    return null; };
  let txt = await peClaude(apiKey, PE_SCOPE_MODEL, [{ type: 'text', text }], 12000);
  let out = parse(txt);
  if (!out) { console.warn('room list unreadable, head:', txt.slice(0, 300)); txt = await peClaude(apiKey, PE_SCOPE_MODEL, [{ type: 'text', text: text + '\n\nReturn ONLY the JSON object, nothing before or after it. Keep "work" under 12 words.' }], 12000); out = parse(txt); }
  if (!out || !Array.isArray(out.rooms) || !out.rooms.length) throw new Error('The AI could not list the rooms.');
  return out;
}

async function peOneRoom(apiKey, description, notes, schema, room) {
  const flowKey = (schema.rooms || {})[room.room] || room.flow || '';
  const flow = (schema.flows || {})[flowKey] || (schema.flows || {})[room.flow];
  if (!flow) return { room: room.room, flow: room.flow, size: room.size, needs: ['No question set for this room; add it by hand'] };
  const isBK = flowKey === 'bath' || flowKey === 'kitchen';
  const text = `You are answering JTXD's estimating questions for ONE room: "${room.room}" (size ${room.size || 'not said'}; work: ${room.work || ''}).

ESTIMATOR'S WALKTHROUGH (whole house; use only what applies to this room):
"""${description}"""

PHOTO NOTES (whole house): ${JSON.stringify(notes)}

THIS ROOM'S QUESTIONS (${flowKey}): ${JSON.stringify(flow)}

${PE_RULES}

${isBK ? `Answer format: "answers" maps question key -> value (a number, or one option exactly as written). "skip" lists category ids with no work.` : `Answer format: "cats" = category ids answered yes, "steps" = step ids answered yes, "values" = { qty.key / select.key / needs key: value }.`}
Return ONLY JSON: {"room":"${room.room}","flow":"${flowKey}","size":"${room.size || ''}",${isBK ? '"answers":{},"skip":[]' : '"cats":[],"steps":[],"values":{}'},"assumptions":[],"needs":[]}`;
  let txt = await peClaude(apiKey, PE_SCOPE_MODEL, [{ type: 'text', text }], 5000);
  let out = peJson(txt, '{', '}');
  if (!out) { txt = await peClaude(apiKey, PE_SCOPE_MODEL, [{ type: 'text', text: text + '\n\nReturn ONLY the JSON object, nothing else.' }], 6000); out = peJson(txt, '{', '}'); }
  if (!out) return { room: room.room, flow: flowKey, size: room.size, needs: ['The AI could not answer this room; add it by hand'] };
  out.room = room.room; out.flow = flowKey; if (!out.size) out.size = room.size || '';
  return out;
}

async function peScope(apiKey, description, notes, schema, set, opts) {
  const plan = await peRoomList(apiKey, description, notes, schema, opts);
  const rooms = new Array(plan.rooms.length); let i = 0, done = 0;
  const worker = async () => { while (i < plan.rooms.length) { const k = i++; rooms[k] = await peOneRoom(apiKey, description, notes, schema, plan.rooms[k]).catch(e => ({ room: plan.rooms[k].room, needs: ['Error: ' + e.message] })); done++; if (set) await set({ progress: `Writing the scope: ${done} of ${plan.rooms.length} rooms` }).catch(() => {}); } };
  await Promise.all([worker(), worker(), worker(), worker(), worker()]);
  // PE_NO_DUP_STD_V1: on JTXD, Job Standards already has the dumpster, trash-out, final clean and permit.
  if (opts && opts.jobStandards) rooms.forEach(r => {
    if (!r || !/^global$/i.test(String(r.room || '').trim())) return;
    const dup = /^(permit|permits|dumpster|trash|clean)/i;
    if (Array.isArray(r.steps)) r.steps = r.steps.filter(x => !dup.test(String(x)));
    if (r.values) Object.keys(r.values).forEach(k => { if (dup.test(k)) delete r.values[k]; });
    r.assumptions = (r.assumptions || []).concat(['Dumpster, trash-out, clean and permit are in Job Standards, not here']);
  });
  return { summary: plan.summary || '', rooms, questions: plan.questions || [] };
}

async function peRun(admin, snap, apiKey) {
  const ref = snap.ref, data = snap.data() || {};
  const set = p => ref.update({ ...p, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  const paths = (data.photoPaths || []).slice(0, 500); // PE_LIMITS_V1: was 300
  const description = String(data.description || '').slice(0, 80000); // PE_LIMITS_V1: was 20,000, which cut Cannonbury's basement off
  let schema; try { schema = JSON.parse(data.schema || '{}'); } catch (e) { schema = {}; }
  const notePaths = (data.notes || []).map(n => n && n.path).filter(Boolean).slice(0, 5);
  if (!description && !paths.length && !notePaths.length) { await set({ status: 'error', error: 'No photos or description.' }); return; }
  const bucket = admin.storage().bucket();
  const pdfs = data.walkText ? [] : await Promise.all(notePaths.map(p => bucket.file(p).download().then(([b]) => b.toString('base64')).catch(() => null))).then(a => a.filter(Boolean));
  // Read the PDF notes once into plain text, so the photo step knows the rooms too.
  let walk = data.walkText || description;
  if (pdfs.length && !data.walkText) {
    await set({ status: 'reading', progress: 'Reading the walkthrough notes' });
    try {
      const t = await peClaude(apiKey, PE_PHOTO_MODEL, pdfs.map(b => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b } }))
        .concat([{ type: 'text', text: 'These are a contractor\'s walkthrough notes for a renovation. Write out everything they say about each room: its size, its condition and the work to be done. Keep every number. Plain text only.' }]), 6000);
      walk = (description ? description + '\n\n' : '') + 'From the attached notes:\n' + t.slice(0, 40000);
    } catch (x) { console.warn('pdf read', x.message); }
  }
  let notes = [];
  if (data.reuseNotes && data.photoNotes) { try { notes = JSON.parse(data.photoNotes) || []; } catch (x) { notes = []; } }
  if (!notes.length && paths.length) await set({ status: 'reading', progress: `Reading photos 0 of ${paths.length}` });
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
  if (!notes.length && paths.length) {
    for (let i = 0; i < batches.length; i += 6) await Promise.all(batches.slice(i, i + 6).map(work));
    notes.sort((a, b) => (a.photo || 0) - (b.photo || 0));
    // Hand the scope to a fresh run (its own 9 minutes): flip to an in-between status, then back to queued.
    await set({ status: 'photos_read', progress: 'Photos read; writing the scope', photoNotes: JSON.stringify(notes).slice(0, 700000), reuseNotes: true, walkText: walk.slice(0, 120000) });
    await set({ status: 'queued' });
    return;
  }
  notes.sort((a, b) => (a.photo || 0) - (b.photo || 0));
  await set({ status: 'scoping', progress: 'Writing the scope room by room', photoNotes: JSON.stringify(notes).slice(0, 700000) });
  const scope = await peScope(apiKey, walk, notes, schema, set, { jobStandards: String(ref.path || '').includes('companies/mtOiSAzppjVbxKdHRJBH/') });
  await set({ status: 'ready', progress: 'Ready', result: JSON.stringify(scope).slice(0, 700000) });
}
module.exports = { peRun };
