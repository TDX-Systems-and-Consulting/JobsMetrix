// JOBSpan Cloud Functions
//
// sendMessageNotificationSms
// ──────────────────────────
// Triggers on every new doc in companies/{companyId}/jobs/{jobId}/messages.
// The client (kytrac-app.js: sendJobMessage / sendPortalMessage) already
// computed WHO should be notified (notifyTargets: [{name,email,phone}])
// and set notifyStatus:'pending' - this function's only job is to
// actually send the SMS via Twilio, since the Twilio auth token can never
// be shipped to the browser.
//
// Routing rule this implements (decided in JOBSpan chat, 7/21/2026):
//   - Customer portal messages -> default to the Owner, UNLESS a specific
//     team member is @mentioned by first name, in which case THEY get it.
//   - Internal team messages -> only notify if someone is @mentioned.
// (Both of those decisions already happened client-side; this function
// doesn't re-derive who to notify, it just sends to whoever's already in
// notifyTargets.)
//
// ── ONE-TIME SETUP REQUIRED (needs Travis's Mac - Firebase CLI + a real
//    Twilio account, neither of which work from the JOBSpan chat sandbox):
//
// 1. cd functions && npm install
// 2. Get a Twilio account (twilio.com) + a Twilio phone number capable of SMS
// 3. Set the Twilio credentials as Firebase Functions config:
//      firebase functions:config:set twilio.sid="ACxxxxxxxx" \
//        twilio.token="your_auth_token" \
//        twilio.from="+1XXXXXXXXXX"
//    (Or migrate to Secret Manager with defineSecret if using functions v2 -
//    either works, config: is simpler to start with.)
// 4. Deploy: firebase deploy --only functions
// 5. Make sure each team member who should get SMS has a phone number saved
//    in Settings > Team Management (the "Cell phone" field added alongside
//    this feature) - no phone number saved = no SMS, silently skipped.
//
// Until deployed, messages still save fine and notifyTargets still gets
// computed and shown in the UI ("📲 Texting so-and-so") - they just won't
// actually receive a text until this function is live.

const { teamToken, withTeamAuth } = require('./team-auth'); // TEAM_AUTH_V1
const functions = withTeamAuth(require('firebase-functions'));
const admin = require('firebase-admin');
admin.initializeApp();

// ── Stripe (per-company, mirrors the QBO connection pattern) ────────
// Each company connects its OWN Stripe account -- critical for
// multi-tenant use. A single shared key would mean every company's
// customer payments land in whoever owns that one key's Stripe/bank
// account, not the company that actually did the job.
//
// Credentials live in stripeTokens/main, a dedicated collection with
// allow read,write: if false in firestore.rules (same treatment as
// quickbooksTokens/googleCalendarTokens) -- never client-readable
// regardless of role. The client only ever sees the non-sensitive
// status doc at settings/stripe (connected boolean, key mode, when).
function stripeDecrypt(enc) {
  let cfgKey = ''; try { cfgKey = (functions.config().qbo || {}).token_encryption_key || ''; } catch (e) {}
  const keys = [process.env.QBO_TOKEN_ENCRYPTION_KEY, cfgKey].map(h => String(h || '').trim()).filter(h => h.length === 64);
  let lastErr = null;
  for (const hex of [...new Set(keys)]) {
    try {
      const [ivHex, tagHex, ctHex] = String(enc).split(':');
      const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(hex, 'hex'), Buffer.from(ivHex, 'hex'));
      d.setAuthTag(Buffer.from(tagHex, 'hex'));
      return Buffer.concat([d.update(Buffer.from(ctHex, 'hex')), d.final()]).toString('utf8');
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('No encryption key available to read the Stripe connection.');
}

async function getStripeConnection(companyId) {
  const db = admin.firestore();
  const ref = db.collection('companies').doc(companyId).collection('stripeTokens').doc('main');
  const doc = await ref.get();
  if (!doc.exists) throw new Error('Stripe is not connected for this company yet - connect it in Settings first.');
  const data = doc.data();
  if (!data.secretKeyEncrypted) throw new Error('Stripe is not connected for this company yet - connect it in Settings first.');
  // STRIPE_KEYS_EITHER_V1 (1/1/27): connectStripeAccount runs without Secret Manager and encrypts with the
  // functions.config() key, while the webhook has the QBO_TOKEN_ENCRYPTION_KEY secret. Try both keys.
  return {
    secretKey: stripeDecrypt(data.secretKeyEncrypted),
    webhookSecret: data.webhookSecretEncrypted ? stripeDecrypt(data.webhookSecretEncrypted) : null,
  };
}

// STRIPE_BACK_V1: is Stripe connected for this company (status doc, no secrets read)?
async function stripeConnectedFor(companyId) {
  const d = await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('stripe').get().catch(() => null);
  return !!(d && d.exists && d.data().connected);
}

async function getStripeClientForCompany(companyId) {
  const conn = await getStripeConnection(companyId);
  return require('stripe')(conn.secretKey);
}

// Callable - a company admin pastes their own Stripe secret key (and,
// once they've registered the webhook endpoint in their own Stripe
// dashboard, its signing secret) to connect their account. Same shape
// as the existing QBO connect flow, just without an OAuth round trip
// since Stripe secret keys work directly.
exports.connectStripeAccount = functions.https.onCall(async (data, context) => {
  // STRIPE_BACK_V1 (Travis 1/1/27): QuickBooks Payments closed the account; Stripe is the processor again.
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId, secretKey, webhookSecret } = data;
  if (!companyId || !secretKey) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing companyId or secretKey.');
  }
  if (context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }
  if (!secretKey.startsWith('sk_')) {
    throw new functions.https.HttpsError('invalid-argument', "That doesn't look like a Stripe secret key (should start with sk_live_ or sk_test_).");
  }

  // Verify the key actually works before saving it.
  try {
    const testClient = require('stripe')(secretKey);
    await testClient.balance.retrieve();
  } catch (e) {
    throw new functions.https.HttpsError('invalid-argument', 'Stripe rejected that key: ' + e.message);
  }

  const keyMode = secretKey.startsWith('sk_live_') ? 'live' : 'test';
  const db = admin.firestore();
  const companyRef = db.collection('companies').doc(companyId);

  const tokenUpdate = { secretKeyEncrypted: encryptSecret(secretKey) };
  if (webhookSecret) tokenUpdate.webhookSecretEncrypted = encryptSecret(webhookSecret);
  await companyRef.collection('stripeTokens').doc('main').set(tokenUpdate, { merge: true });

  // Non-sensitive status doc the client is actually allowed to read.
  await companyRef.collection('settings').doc('stripe').set({
    connected: true,
    keyMode,
    hasWebhook: !!webhookSecret,
    connectedAt: admin.firestore.FieldValue.serverTimestamp(),
    connectedBy: context.auth.token.email || context.auth.uid,
  }, { merge: true });

  return { success: true, mode: keyMode };
});

exports.disconnectStripeAccount = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId } = data;
  if (context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }
  const companyRef = admin.firestore().collection('companies').doc(companyId);
  await companyRef.collection('stripeTokens').doc('main').delete();
  await companyRef.collection('settings').doc('stripe').set({ connected: false }, { merge: true });
  return { success: true };
});

function getTwilioClient() {
  // Prefer environment variables (recommended post-2027 approach)
  // Fall back to functions.config() for backward compatibility
  const sid   = process.env.TWILIO_SID   || (functions.config().twilio || {}).sid;
  const token = process.env.TWILIO_TOKEN || (functions.config().twilio || {}).token;
  const from  = process.env.TWILIO_FROM  || (functions.config().twilio || {}).from;
  if (!sid || !token) return null;
  const twilio = require('twilio');
  return { client: twilio(sid, token), from };
}

// Plivo -- replaces Twilio for SMS, migrated 2026-09-26. Deliberately a
// SEPARATE company from Twilio/SendGrid (which merged Feb 2026) -- the
// whole point is not having one account review able to take down email
// AND texting at once, same lesson as the Gmail migration earlier.
function getPlivoClient() {
  const authId = process.env.PLIVO_AUTH_ID;
  const authToken = process.env.PLIVO_AUTH_TOKEN;
  const from = process.env.PLIVO_FROM;
  if (!authId || !authToken || !from) return null;
  const plivo = require('plivo');
  return { client: new plivo.Client(authId, authToken), from };
}

// syncMyClaims
// ────────────
// Sets Firebase Auth Custom Claims (companyId, role, fullAccessOverride)
// on the calling user, which is the ONLY thing Firestore Security Rules
// can trust for role checks - the client-side role display in the app
// is a UX convenience, this is the actual security boundary. Mirrors the
// same company-resolution logic as resolveCompany()/loadUserRole() in
// kytrac-app.js (owner match, then memberEmails match, then team doc
// lookup by email), but running server-side where it can't be spoofed.
//
// Called by the client right after login, followed by a forced ID token
// refresh (getIdToken(true)) so the new claims take effect immediately
// without requiring a full sign-out/sign-in.
// CREW_ADMIN_V1 (Travis 11/23/26): the Office Manager adds and manages crew
// (Field Technicians / Team Leads) so they can clock in, sets their pay
// (per day or per hour) and which jobs they're assigned to. settings/team is
// Owner-only in the rules, so this runs server-side with the caller's role
// checked here. An Office Manager can never create or edit an Owner/office role.
const CREW_ROLES = ['Field Technician', 'Team Lead'];
exports.crewManage = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const tok = context.auth.token || {};
  const companyId = String(data.companyId || '');
  if (!companyId || tok.companyId !== companyId) throw new functions.https.HttpsError('permission-denied', 'Not your company.');
  const isOwner = tok.role === 'Owner' || tok.fullAccessOverride === true;
  if (!isOwner && tok.role !== 'Office Manager') throw new functions.https.HttpsError('permission-denied', 'Only an Owner or the Office Manager can manage crew.');
  const email = String(data.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new functions.https.HttpsError('invalid-argument', 'Enter a valid email address.');
  const key = email.replace(/\./g, '_');
  const db = admin.firestore();
  const teamRef = db.collection('companies').doc(companyId).collection('settings').doc('team');
  const teamDoc = await teamRef.get();
  const existing = teamDoc.exists ? ((teamDoc.data().members || {})[key] || null) : null;
  if (existing && !CREW_ROLES.includes(existing.role) && !isOwner) throw new functions.https.HttpsError('permission-denied', 'That person is not crew; only an Owner can change them.');
  const action = data.action || 'save';
  if (action === 'remove') {
    if (!existing) return { ok: true };
    await teamRef.set({ members: { [key]: admin.firestore.FieldValue.delete() } }, { merge: true });
    await db.collection('companies').doc(companyId).update({ memberEmails: admin.firestore.FieldValue.arrayRemove(email) }).catch(() => {});
    return { ok: true, removed: email };
  }
  const role = CREW_ROLES.includes(data.role) ? data.role : (existing && existing.role) || 'Field Technician';
  const name = String(data.name || (existing && existing.name) || '').trim();
  if (!name) throw new functions.https.HttpsError('invalid-argument', 'Enter their name.');
  const rate = Number(data.rate);
  const member = {
    email, name, role,
    paymentType: data.payBasis === 'day' ? 'daily' : 'hourly',
    burdenedRate: isFinite(rate) && rate >= 0 ? Math.round(rate * 100) / 100 : (existing && existing.burdenedRate) || 0,
    assignedJobIds: Array.isArray(data.assignedJobIds) ? data.assignedJobIds.map(String).slice(0, 50) : ((existing && existing.assignedJobIds) || []),
    phone: String(data.phone || (existing && existing.phone) || '').trim(),
    updatedAt: new Date().toISOString(), updatedBy: (tok.email || '').toLowerCase(),
  };
  if (!existing) { member.addedAt = member.updatedAt; member.addedBy = member.updatedBy; }
  await teamRef.set({ members: { [key]: member } }, { merge: true });
  await db.collection('companies').doc(companyId).update({ memberEmails: admin.firestore.FieldValue.arrayUnion(email) });
  return { ok: true, member };
});

// MONEY_LOCK_V1: crew and superintendents can't open invoices, but "no deposit, no
// start date" still has to work for them. Answers yes or no only, never an amount.
exports.jobDepositPaid = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId, jobId = String((data && data.jobId) || '');
  if (!companyId) throw new functions.https.HttpsError('permission-denied', 'No company on this account.');
  if (!jobId || jobId.includes('/')) throw new functions.https.HttpsError('invalid-argument', 'Missing job.');
  const s = await admin.firestore().collection('companies').doc(companyId).collection('jobs').doc(jobId).collection('invoices').get();
  return { paid: s.docs.some((d) => { const i = d.data(); return i.status === 'Paid' ? (Number(i.amtPaid) || Number(i.total) || 0) > 0 : (Number(i.amtPaid) || 0) > 0; }) };
});

exports.syncMyClaims = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  }
  const email = (context.auth.token.email || '').toLowerCase();
  const uid = context.auth.uid;
  const db = admin.firestore();

  // TEAM_AUTH_V1: an email nobody proved they own gets no company, and loses any it was given before.
  if (!context.auth.teamSignIn) {
    const rec = await admin.auth().getUser(uid);
    if (!rec.emailVerified && rec.customClaims && rec.customClaims.companyId) await admin.auth().setCustomUserClaims(uid, null);
    throw new functions.https.HttpsError('permission-denied', 'Sign in with Google to open your company.');
  }

  let companyId = null;
  let isOwner = false;

  const ownerSnap = await db.collection('companies').where('ownerEmail', '==', email).limit(1).get();
  if (!ownerSnap.empty) {
    companyId = ownerSnap.docs[0].id;
    isOwner = true;
  } else {
    const memberSnap = await db.collection('companies').where('memberEmails', 'array-contains', email).limit(1).get();
    if (!memberSnap.empty) companyId = memberSnap.docs[0].id;
  }

  if (!companyId) {
    // No company yet (brand new user) - clear any stale claims from a
    // previous company; client shows the onboarding flow in this case.
    await admin.auth().setCustomUserClaims(uid, null);
    return { companyId: null, role: null };
  }

  let role = 'Owner';
  let fullAccessOverride = false;

  if (!isOwner) {
    const teamDoc = await db.collection('companies').doc(companyId).collection('settings').doc('team').get();
    const key = email.replace(/\./g, '_');
    const member = teamDoc.exists ? (teamDoc.data().members || {})[key] : null;
    if (!member) {
      // memberEmails said they belong here, but there's no active team
      // entry (removed, or a stale/bad invite) - deny rather than
      // silently granting some default role.
      await admin.auth().setCustomUserClaims(uid, null);
      throw new functions.https.HttpsError('permission-denied', 'You are not an active member of this company. Contact your Owner.');
    }
    role = member.role || 'Field Technician';
    fullAccessOverride = !!member.fullAccessOverride;
  }

  await admin.auth().setCustomUserClaims(uid, { companyId, role, fullAccessOverride });
  return { companyId, role, fullAccessOverride };
});

// ════════════════════════════════════════════════════════════════════
// Google Calendar integration
// ════════════════════════════════════════════════════════════════════
// Direction: JOBSpan -> Google Calendar only (one-way push), decided in
// chat 7/23/2026. Each team member connects their OWN Google Calendar
// (not one shared company calendar). Syncs both:
//   1. Personal calendar events (companies/{cid}/calendarEvents) -> the
//      event's assignee's calendar
//   2. Job phases (companies/{cid}/jobs/{jid}/phases) -> every crew
//      member on that job who has connected their calendar
//
// ── ONE-TIME SETUP REQUIRED (Google Cloud Console, needs Travis - not
//    doable from the JOBSpan chat sandbox):
//
// 1. Go to console.cloud.google.com, create or select a project
// 2. Enable the "Google Calendar API" (APIs & Services > Library)
// 3. APIs & Services > OAuth consent screen:
//    - User Type: "Internal" if this Cloud project is associated with
//      the 7pillarsgroup.com Google Workspace (Internal apps skip
//      Google's verification review entirely - much simpler). If the
//      project isn't Workspace-associated, use "External" and add each
//      team member's email as a test user, or submit for verification.
//    - Scope needed: https://www.googleapis.com/auth/calendar.events
// 4. APIs & Services > Credentials > Create Credentials > OAuth client ID
//    - Application type: Web application
//    - Authorized redirect URI: the deployed URL of gcalOAuthCallback,
//      e.g. https://us-central1-kytrac-72d91.cloudfunctions.net/gcalOAuthCallback
//      (get the exact URL after first deploy, then add it here and
//      redeploy - chicken-and-egg, that's normal)
// 5. Set the client ID/secret as Firebase config:
//      firebase functions:config:set google.client_id="xxx.apps.googleusercontent.com" \
//        google.client_secret="xxx" \
//        google.redirect_uri="https://us-central1-kytrac-72d91.cloudfunctions.net/gcalOAuthCallback"
// 6. Deploy: firebase deploy --only functions
// 7. Each team member clicks "Connect Google Calendar" on the Calendar
//    page in JOBSpan and signs into their 7pillarsgroup.com account.
//
// Until connected, events/phases still save fine in JOBSpan - they just
// don't push anywhere until that person connects their calendar.

const { google } = require('googleapis');

function getGoogleOAuthConfig() {
  // Try process.env first (set via firebase functions:secrets or .env),
  // fall back to functions.config() for backward compatibility.
  const client_id = process.env.GOOGLE_CLIENT_ID || (functions.config().google || {}).client_id;
  const client_secret = process.env.GOOGLE_CLIENT_SECRET || (functions.config().google || {}).client_secret;
  const redirect_uri = process.env.GOOGLE_REDIRECT_URI || (functions.config().google || {}).redirect_uri;
  if (!client_id || !client_secret || !redirect_uri) return null;
  return { client_id, client_secret, redirect_uri };
}

function newOAuth2Client() {
  const cfg = getGoogleOAuthConfig();
  if (!cfg) return null;
  return new google.auth.OAuth2(cfg.client_id, cfg.client_secret, cfg.redirect_uri);
}

// gcalOAuthStart
// ──────────────
// Client sends their Firebase ID token as ?token=... (verified here
// before redirecting to Google, so a stranger can't kick off an OAuth
// flow that gets tied to someone else's account). Redirects to Google's
// consent screen with state=base64(companyId:uid) so the callback knows
// whose tokens these are without trusting anything else from the client.
exports.gcalOAuthStart = functions.https.onRequest(async (req, res) => {
  const oauth2Client = newOAuth2Client();
  if (!oauth2Client) {
    res.status(500).send('Google Calendar OAuth is not configured yet (functions.config().google missing). See DEPLOY_GCAL.md.');
    return;
  }
  const idToken = req.query.token;
  if (!idToken) { res.status(400).send('Missing token'); return; }

  let decoded;
  try {
    decoded = teamToken(await admin.auth().verifyIdToken(idToken));
  } catch (e) {
    res.status(401).send('Invalid or expired session - please reload JOBSpan and try again.');
    return;
  }

  const companyId = req.query.companyId;
  if (!companyId) { res.status(400).send('Missing companyId'); return; }
  if (decoded.companyId !== companyId) { res.status(403).send('You are not a member of this company.'); return; }

  const state = Buffer.from(JSON.stringify({ companyId, uid: decoded.uid })).toString('base64');
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',      // needed to get a refresh_token
    prompt: 'consent',           // forces refresh_token on every connect, not just the first
    scope: ['https://www.googleapis.com/auth/calendar.events'],
    state
  });
  res.redirect(authUrl);
});

// gcalOAuthCallback
// ──────────────────
// Google redirects here after the user approves. Exchanges the code for
// tokens, stores the refresh_token in the locked-down googleCalendarTokens
// collection (never client-readable), and flips a plain boolean flag on
// the team member record so the UI can show "Connected".
exports.gcalOAuthCallback = functions.https.onRequest(async (req, res) => {
  console.log('gcalOAuthCallback invoked, error:', req.query.error || 'none', 'code:', !!req.query.code);
  try {
    const oauth2Client = newOAuth2Client();
    if (!oauth2Client) {
      res.status(500).send('Google Calendar OAuth is not configured yet.');
      return;
    }
    const { code, state, error } = req.query;
    if (error) { res.status(400).send('Google denied access: ' + error); return; }
    if (!code || !state) { res.status(400).send('Missing code/state from Google.'); return; }

    let parsed;
    try { parsed = JSON.parse(Buffer.from(state, 'base64').toString('utf8')); }
    catch (e) { res.status(400).send('Invalid state.'); return; }
    const { companyId, uid } = parsed;

    const cfg = getGoogleOAuthConfig();
    console.log('GCal callback - client_id prefix:', cfg?.client_id?.slice(0, 20), 'secret_len:', cfg?.client_secret?.length);

    const { tokens } = await oauth2Client.getToken(code);
    if (!tokens.refresh_token) {
      res.status(400).send('Google did not return a refresh token. Please disconnect and reconnect.');
      return;
    }
    const db = admin.firestore();
    await db.collection('companies').doc(companyId).collection('googleCalendarTokens').doc(uid).set({
      refreshToken: tokens.refresh_token,
      connectedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    const email = (await admin.auth().getUser(uid)).email.toLowerCase();
    const key = email.replace(/\./g, '_');
    await db.collection('companies').doc(companyId).collection('settings').doc('team').set(
      { members: { [key]: { googleCalendarConnected: true } } },
      { merge: true }
    );
    res.send('<html><body style="font-family:sans-serif;text-align:center;padding:60px"><h2>✅ Google Calendar connected</h2><p>You can close this tab and go back to JOBSpan.</p></body></html>');
  } catch (e) {
    console.error('gcalOAuthCallback top-level error:', e.message, e.stack);
    res.status(500).send('Error connecting Google Calendar: ' + e.message);
  }
});

// gcalDisconnect (callable)
// ─────────────────────────
// Lets a user disconnect their own calendar - deletes the stored token
// and clears the status flag. Does not revoke the Google-side grant
// (Google still shows JOBSpan under their connected apps until they
// remove it there too) but stops all future syncing immediately.
exports.gcalDisconnect = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const companyId = data.companyId;
  if (!companyId) throw new functions.https.HttpsError('invalid-argument', 'Missing companyId.');
  if (context.auth.token.companyId !== companyId) throw new functions.https.HttpsError('permission-denied', 'Not your company.');
  const uid = context.auth.uid;
  const db = admin.firestore();
  await db.collection('companies').doc(companyId).collection('googleCalendarTokens').doc(uid).delete();
  const email = (context.auth.token.email || '').toLowerCase();
  const key = email.replace(/\./g, '_');
  await db.collection('companies').doc(companyId).collection('settings').doc('team').set(
    { members: { [key]: { googleCalendarConnected: false } } },
    { merge: true }
  );
  return { disconnected: true };
});

// Loads a ready-to-use Calendar API client for a given user, or null if
// they haven't connected (not an error - just means "don't sync for them").
async function getCalendarClientForUser(companyId, uid) {
  const db = admin.firestore();
  const tokenDoc = await db.collection('companies').doc(companyId).collection('googleCalendarTokens').doc(uid).get();
  if (!tokenDoc.exists) return null;
  const oauth2Client = newOAuth2Client();
  if (!oauth2Client) return null;
  oauth2Client.setCredentials({ refresh_token: tokenDoc.data().refreshToken });
  return google.calendar({ version: 'v3', auth: oauth2Client });
}

// Looks up the Firebase uid for a team member by email, needed since
// JOBSpan's own data model keys people by email but the Calendar tokens
// are keyed by uid.
async function getUidForEmail(email) {
  try {
    const user = await admin.auth().getUserByEmail(email);
    return user.uid;
  } catch (e) {
    return null; // they've never signed into JOBSpan/Firebase Auth yet
  }
}

// pushPersonalEventToGCal
// ───────────────────────
// Personal calendar events (companies/{cid}/calendarEvents) either
// belong to one specific assignee, or to "Everyone (All Team)" -- the
// client saves that second case as assignee: '' (see calEventAssignee
// dropdown, value="" for the "Everyone" option). The empty string is
// falsy, so this used to hit the early `if (!assigneeEmail) return`
// and get silently skipped entirely -- confirmed live: a real "Team
// Meeting" event assigned to Everyone showed correctly inside JOBSpan
// itself (that's just reading local Firestore data) but never reached
// Google Calendar, and therefore never reached PlannerXD either, since
// PlannerXD only ever pulls from Google, never talks to JOBSpan
// directly. Single-assignee events were never affected by this --
// only "Everyone" ones silently vanished at the sync step.
function buildPersonalEventBody(after) {
  // Was reading after.endTime directly -- but the client-side save
  // function (saveCalendarEvent) never actually saves a field with
  // that name. It computes and saves `duration` (minutes) instead --
  // e.g. 8am to 4pm becomes { time: '08:00', duration: 480 }, never
  // an endTime field. after.endTime was therefore ALWAYS undefined,
  // silently falling back to after.time on every single timed event
  // ever pushed here -- not just this one. Every past sync of a
  // timed personal event has shown up on Google Calendar as a zero-
  // duration start=end event regardless of what duration the user
  // actually picked. Computing the real end time from start +
  // duration instead, matching what the client actually saves.
  let endDateTime = after.date;
  if (after.time && after.duration) {
    const [sh, sm] = after.time.split(':').map(Number);
    let totalMin = sh * 60 + sm + Number(after.duration);
    let endDate = after.date;
    if (totalMin >= 1440) {
      // Rolled past midnight -- advance the calendar date, same as
      // the client's own wrap-around handling for an overnight event.
      totalMin -= 1440;
      const d = new Date(after.date + 'T00:00:00');
      d.setDate(d.getDate() + 1);
      endDate = d.toISOString().split('T')[0];
    }
    const eh = String(Math.floor(totalMin / 60)).padStart(2, '0');
    const em = String(totalMin % 60).padStart(2, '0');
    endDateTime = `${endDate}T${eh}:${em}:00`;
  }

  return {
    summary: after.title || 'JOBSpan Event',
    description: after.meetLink ? `Meet link: ${after.meetLink}` : (after.notes || undefined),
    location: after.location || undefined,
    start: after.time
      ? { dateTime: `${after.date}T${after.time}:00`, timeZone: 'America/Chicago' }
      : { date: after.date },
    end: after.time
      ? { dateTime: endDateTime, timeZone: 'America/Chicago' }
      : { date: after.date }
  };
}

exports.pushPersonalEventToGCal = functions.firestore
  .document('companies/{companyId}/calendarEvents/{eventId}')
  .onWrite(async (change, context) => {
    const { companyId, eventId } = context.params;
    const before = change.before.exists ? change.before.data() : null;
    const after = change.after.exists ? change.after.data() : null;
    const assigneeEmail = (after || before)?.assignee;
    console.log('pushPersonalEventToGCal fired', eventId, 'assignee:', assigneeEmail || '(Everyone)');

    if (assigneeEmail) {
      // ── Single assignee ──
      const uid = await getUidForEmail(assigneeEmail);
      console.log('pushPersonalEventToGCal uid for', assigneeEmail, ':', uid);
      if (!uid) { console.log('No uid found - user never logged in'); return null; }
      const cal = await getCalendarClientForUser(companyId, uid);
      console.log('pushPersonalEventToGCal cal client:', cal ? 'obtained' : 'null - not connected');

      // Real bug found and fixed here: if this event was previously
      // "Everyone" (tracked via the plural gcalEventIds map below)
      // and just got reassigned to one specific person, this branch
      // used to only ever look at the singular gcalEventId field --
      // which doesn't exist yet on a from-Everyone event -- so it
      // created a brand-new Google event and left every original
      // Everyone-era event (including the reassigned person's own
      // copy of it) permanently orphaned on Google Calendar, with no
      // code path that ever cleaned them up. Clean those up here,
      // on the same team-member loop pushPhaseToGCal/the Everyone
      // branch below already use.
      if (before?.gcalEventIds && Object.keys(before.gcalEventIds).length) {
        const db2 = admin.firestore();
        const teamDoc2 = await db2.collection('companies').doc(companyId).collection('settings').doc('team').get();
        const teamData2 = teamDoc2.exists ? teamDoc2.data() : null;
        const members2 = teamData2
          ? (teamData2.members && typeof teamData2.members === 'object'
              ? Object.values(teamData2.members)
              : Object.values(teamData2).filter(v => v && typeof v === 'object' && (v.email || v.role)))
          : [];
        for (const m of members2) {
          if (!m.email) continue;
          const mUid = await getUidForEmail(m.email);
          if (!mUid || !before.gcalEventIds[mUid]) continue;
          const mCal = await getCalendarClientForUser(companyId, mUid);
          if (!mCal) continue;
          try { await mCal.events.delete({ calendarId: 'primary', eventId: before.gcalEventIds[mUid] }); }
          catch (e) { console.warn('cleanup of old Everyone-event failed for', m.email, ':', e.message); }
        }
      }

      if (!after) {
        if (before?.gcalEventId) {
          try { await cal.events.delete({ calendarId: 'primary', eventId: before.gcalEventId }); }
          catch (e) { console.warn('gcal delete failed (may already be gone):', e.message); }
        }
        return null;
      }

      const eventBody = buildPersonalEventBody(after);
      try {
        if (after.gcalEventId) {
          await cal.events.update({ calendarId: 'primary', eventId: after.gcalEventId, requestBody: eventBody });
        } else {
          const created = await cal.events.insert({ calendarId: 'primary', requestBody: eventBody });
          await change.after.ref.update({ gcalEventId: created.data.id, gcalEventIds: admin.firestore.FieldValue.delete() });
        }
      } catch (e) {
        console.error('pushPersonalEventToGCal failed:', e.message);
      }
      return null;
    }

    // ── "Everyone (All Team)" -- new path, mirrors pushPhaseToGCal's
    // multi-calendar pattern below: one Google event per connected
    // team member, IDs tracked in a gcalEventIds map instead of a
    // single gcalEventId, since one JOBSpan event now corresponds to
    // several different Google Calendar events.
    const db = admin.firestore();
    const teamDoc = await db.collection('companies').doc(companyId).collection('settings').doc('team').get();
    const teamData = teamDoc.exists ? teamDoc.data() : null;
    const members = teamData
      ? (teamData.members && typeof teamData.members === 'object'
          ? Object.values(teamData.members)
          : Object.values(teamData).filter(v => v && typeof v === 'object' && (v.email || v.role)))
      : [];
    if (!members.length) { console.log('No team members found - skipping Everyone push'); return null; }

    // Same real bug, other direction: if this event was previously a
    // single-assignee event (singular gcalEventId) and just got
    // reassigned to Everyone, clean up that one old event too, before
    // the loop below creates the new per-member ones.
    if (before?.gcalEventId && before?.assignee) {
      const oldUid = await getUidForEmail(before.assignee);
      if (oldUid) {
        const oldCal = await getCalendarClientForUser(companyId, oldUid);
        if (oldCal) {
          try { await oldCal.events.delete({ calendarId: 'primary', eventId: before.gcalEventId }); }
          catch (e) { console.warn('cleanup of old single-assignee event failed:', e.message); }
        }
      }
    }

    const gcalEventIds = { ...((after || before)?.gcalEventIds || {}) };
    let idsChanged = false;

    for (const member of members) {
      if (!member.email) continue;
      const uid = await getUidForEmail(member.email);
      if (!uid) continue;
      const cal = await getCalendarClientForUser(companyId, uid);
      if (!cal) continue;

      if (!after) {
        if (gcalEventIds[uid]) {
          try { await cal.events.delete({ calendarId: 'primary', eventId: gcalEventIds[uid] }); }
          catch (e) { console.warn('gcal Everyone-event delete failed for', member.email, ':', e.message); }
        }
        continue;
      }

      const eventBody = buildPersonalEventBody(after);
      try {
        if (gcalEventIds[uid]) {
          await cal.events.update({ calendarId: 'primary', eventId: gcalEventIds[uid], requestBody: eventBody });
        } else {
          const created = await cal.events.insert({ calendarId: 'primary', requestBody: eventBody });
          gcalEventIds[uid] = created.data.id;
          idsChanged = true;
        }
      } catch (e) {
        console.error('pushPersonalEventToGCal (Everyone) failed for', member.email, ':', e.message);
      }
    }

    if (after && idsChanged) {
      await change.after.ref.update({ gcalEventIds, gcalEventId: admin.firestore.FieldValue.delete() });
    }
    return null;
  });

// pushPhaseToGCal
// ───────────────
// Simplified 2026-09-28 per Travis: now JOB-level, not per-room. Every
// scheduled job pushes ONE event PER WORK DAY (Mon-Fri) in its
// startDate..endDate range, 8:00 AM - 4:30 PM Central, to every crew
// member's calendar who's connected -- not one giant multi-day banner,
// and not one event per room. Fires on the job document itself now,
// watching crew/startDate/endDate specifically (not every unrelated job
// edit -- notes, phone number, etc. shouldn't touch anyone's calendar).
//
// gcalEventIds is now nested: {uid: {'YYYY-MM-DD': eventId}}, so each
// person's each individual work day is tracked separately -- needed to
// correctly add newly-covered days, update ones whose time didn't
// change, and delete days that fall out of range (job shortened, a crew
// member removed) without touching days that are still valid.
function listWorkDaysISO(startISO, endISO) {
  const days = [];
  const d = new Date(startISO + 'T00:00:00');
  const end = new Date(endISO + 'T00:00:00');
  while (d <= end) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) days.push(d.toISOString().split('T')[0]);
    d.setDate(d.getDate() + 1);
  }
  return days;
}

exports.pushPhaseToGCal = functions.firestore
  .document('companies/{companyId}/jobs/{jobId}')
  .onWrite(async (change, context) => {
    const { companyId, jobId } = context.params;
    const before = change.before.exists ? change.before.data() : null;
    const after = change.after.exists ? change.after.data() : null;
    if (!after) return null; // job deleted -- leaving stray calendar events rather than guessing is safer than a delete-everything path here

    const crewChanged = JSON.stringify(before?.crew||[]) !== JSON.stringify(after?.crew||[]);
    const datesChanged = before?.startDate !== after?.startDate || before?.endDate !== after?.endDate;
    if (!crewChanged && !datesChanged) return null;

    const newWorkDays = (after.startDate && after.endDate) ? listWorkDaysISO(after.startDate, after.endDate) : [];
    const newWorkDaySet = new Set(newWorkDays);

    // Union of before+after crew, so someone just REMOVED from crew
    // still gets their stale events cleaned up, not just skipped.
    const allMembers = [...(before?.crew||[]), ...(after?.crew||[])];
    const seenEmails = new Set();
    const gcalEventIds = { ...(after.gcalEventIds || {}) };
    let idsChanged = false;

    for (const member of allMembers) {
      if (!member.email || seenEmails.has(member.email)) continue;
      seenEmails.add(member.email);
      const uid = await getUidForEmail(member.email);
      if (!uid) continue;
      const cal = await getCalendarClientForUser(companyId, uid);
      if (!cal) continue;

      const stillOnCrew = (after.crew||[]).some(c => c.email === member.email);
      const existingDays = { ...(gcalEventIds[uid] || {}) };

      // Delete any previously-created day that's no longer valid: job
      // shortened, dates cleared, or this person removed from crew.
      for (const isoDate of Object.keys(existingDays)) {
        if (stillOnCrew && newWorkDaySet.has(isoDate)) continue;
        try { await cal.events.delete({ calendarId: 'primary', eventId: existingDays[isoDate] }); }
        catch (e) { console.warn('gcal day delete failed:', e.message); }
        delete existingDays[isoDate];
        idsChanged = true;
      }

      if (stillOnCrew) {
        for (const isoDate of newWorkDays) {
          const eventBody = {
            summary: `${after.jobNumber || after.name || 'Job'} — ${after.name || ''}`.trim(),
            description: `JOBSpan job schedule${after.jobNumber ? ' (' + after.jobNumber + ')' : ''}`,
            start: { dateTime: `${isoDate}T08:00:00`, timeZone: 'America/Chicago' },
            end: { dateTime: `${isoDate}T16:30:00`, timeZone: 'America/Chicago' },
          };
          try {
            if (existingDays[isoDate]) {
              await cal.events.update({ calendarId: 'primary', eventId: existingDays[isoDate], requestBody: eventBody });
            } else {
              const created = await cal.events.insert({ calendarId: 'primary', requestBody: eventBody });
              existingDays[isoDate] = created.data.id;
              idsChanged = true;
            }
          } catch (e) {
            console.error('pushPhaseToGCal failed for', member.email, isoDate, ':', e.message);
          }
        }
      }

      gcalEventIds[uid] = existingDays;
    }

    if (idsChanged) {
      await change.after.ref.update({ gcalEventIds });
    }
    return null;
  });

// ════════════════════════════════════════════════════════════════════
// QuickBooks Online integration
// ════════════════════════════════════════════════════════════════════
// ONE company-wide QuickBooks connection per JOBSpan company (unlike
// Google Calendar above, which is per-team-member) - whoever with full
// access connects it, the whole company's invoices push through that
// one QBO company file. Decided in chat 7/24/2026: v1 is a MANUAL,
// cascading push triggered by clicking "Push to QuickBooks" on an
// invoice - not an automatic sync on every write, so nothing pushes
// until Travis (or another full-access user) chooses to send it.
//
// Clicking that button runs, in order, skipping any step already done:
//   1. Customer - find-or-create a QBO Customer matching this job's
//      linked customer record (companies/{cid}/customers/{custId}),
//      store the returned Id back on that doc (qbCustomerId) so future
//      jobs for the same customer reuse it instead of duplicating.
//   2. Estimate - if the job has a latest proposal that hasn't been
//      pushed yet, create a QBO Estimate for it (qbEstimateId). Not
//      fatal if there's no proposal on file (e.g. a handshake job) -
//      Invoice push still proceeds either way.
//   3. Invoice - create (or update, if already pushed once) the QBO
//      Invoice for this specific invoice doc (qbInvoiceId).
//   4. Payment - if amtPaid has increased since the last push
//      (qbLastSyncedAmtPaid), record a QBO Payment for just the
//      difference, linked to the Invoice - so re-pushing the same
//      invoice after a partial payment never double-counts.
//
// v1 SIMPLIFICATION (flagged, not silently skipped): QBO requires every
// Estimate/Invoice line to reference an Item from their own
// products/services catalog. JOBSpan doesn't maintain a matching
// catalog inside QBO, so each push sends ONE lump-sum line against a
// single catch-all Service item (auto-detected and cached on first
// use - see getDefaultQboItemId). True line-by-line catalog mapping is
// a real v2 upgrade.
//
// ── ONE-TIME SETUP REQUIRED (Intuit Developer + Firebase CLI, needs
//    Travis - not doable from the JOBSpan chat sandbox): see
//    functions/DEPLOY_QBO.md for the full walkthrough.

const QBO_AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2'; // QBO_KEYS_V2: new Intuit app (Dec 6 2026) — secrets re-read on deploy
const QBO_TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const QBO_REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const QBO_FULL_ACCESS_ROLES = ['Owner', 'Project Manager', 'Accounting'];

// ── Refresh token encryption (AES-256-GCM) ──────────────────────────
// The QBO refresh token is a standing credential to TDX Holdings' real
// financial data - Firestore security rules already block ALL client
// reads of it (see quickbooksTokens rule in firestore.rules), but
// Intuit's own security requirements additionally call for encrypting
// it at the application level with a symmetric key kept in a separate
// config value (functions.config().qbo.token_encryption_key), not
// alongside the data itself. Generate that key once with:
//   openssl rand -hex 32
// and set it via firebase functions:config:set (see DEPLOY_QBO.md) -
// never hardcode it here.
const crypto = require('crypto');

function getQboEncryptionKey() {
  const hex = process.env.QBO_TOKEN_ENCRYPTION_KEY || (functions.config().qbo || {}).token_encryption_key;
  if (!hex || hex.length !== 64) {
    throw new Error('QuickBooks token encryption key is missing or invalid (set QBO_TOKEN_ENCRYPTION_KEY, a 32-byte hex string). See DEPLOY_QBO.md.');
  }
  return Buffer.from(hex, 'hex');
}

// Generic secret-at-rest encryption -- same AES-256-GCM approach QBO tokens
// already use, reusing the same encryption key. Not QBO-specific despite the
// function name below (kept for backward compatibility with existing call
// sites) -- this is the right primitive for any per-company secret,
// including each company's own Stripe key.
function encryptSecret(plaintext) {
  const key = getQboEncryptionKey();
  const iv = crypto.randomBytes(12); // 96-bit IV, standard for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv.toString('hex'), authTag.toString('hex'), ciphertext.toString('hex')].join(':');
}

function decryptSecret(encrypted) {
  const key = getQboEncryptionKey();
  const [ivHex, authTagHex, ciphertextHex] = String(encrypted).split(':');
  if (!ivHex || !authTagHex || !ciphertextHex) throw new Error('Stored secret is malformed or was saved before encryption was enabled.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()]);
  return plaintext.toString('utf8');
}

// Returns a single string "iv:authTag:ciphertext" (all hex) so it drops
// into one Firestore field with no schema change elsewhere.
function encryptQboToken(plaintext) { return encryptSecret(plaintext); }
function decryptQboToken(encrypted) {
  try {
    return decryptSecret(encrypted);
  } catch (e) {
    throw new Error('Stored QuickBooks token is malformed or was saved before encryption was enabled - please reconnect QuickBooks in Settings.');
  }
}

function isQboFullAccess(token) {
  return QBO_FULL_ACCESS_ROLES.includes(token.role) || token.fullAccessOverride === true;
}
// QBO_RESTORE_V1: the Office Manager sends invoices and records payments;
// connecting or disconnecting the books stays with Owner/PM/Accounting.
function isQboInvoiceAccess(token) {
  return isQboFullAccess(token) || token.role === 'Office Manager';
}

function getQboOAuthConfig() {
  // Prefers Secret Manager (process.env), same pattern already used for
  // QBO_TOKEN_ENCRYPTION_KEY below and for Gmail/Chat/Plivo tonight --
  // falls back to the legacy functions.config() mechanism (which needs a
  // local `firebase` CLI session to set, not doable from a browser-only
  // session) only if the env vars aren't set.
  const legacy = functions.config().qbo || {};
  const clientId = process.env.QBO_CLIENT_ID || legacy.client_id;
  const clientSecret = process.env.QBO_CLIENT_SECRET || legacy.client_secret;
  const redirectUri = process.env.QBO_REDIRECT_URI || legacy.redirect_uri;
  const environment = process.env.QBO_ENVIRONMENT || legacy.environment;
  if (!clientId || !clientSecret || !redirectUri) return null;
  return {
    clientId,
    clientSecret,
    redirectUri,
    environment: environment === 'production' ? 'production' : 'sandbox'
  };
}

function qboApiBase(environment) {
  return environment === 'production'
    ? 'https://quickbooks.api.intuit.com'
    : 'https://sandbox-quickbooks.api.intuit.com';
}

function qboBasicAuthHeader(cfg) {
  return 'Basic ' + Buffer.from(cfg.clientId + ':' + cfg.clientSecret).toString('base64');
}

// qbOAuthStart
// ────────────
// Requires a valid Firebase ID token (?token=...) AND a full-access
// role, same protection shape as gcalOAuthStart above but with a
// stricter role check - this connects ONE shared company-wide
// financial account, so it needs to be locked down harder than an
// individual's calendar.
exports.qbOAuthStart = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'] }).https.onRequest(async (req, res) => {
  const cfg = getQboOAuthConfig();
  if (!cfg) {
    res.status(500).send('QuickBooks OAuth is not configured yet (functions.config().qbo missing). See functions/DEPLOY_QBO.md.');
    return;
  }
  const idToken = req.query.token;
  const companyId = req.query.companyId;
  if (!idToken) { res.status(400).send('Missing token'); return; }
  if (!companyId) { res.status(400).send('Missing companyId'); return; }

  let decoded;
  try {
    decoded = teamToken(await admin.auth().verifyIdToken(idToken));
  } catch (e) {
    res.status(401).send('Invalid or expired session - please reload JOBSpan and try again.');
    return;
  }
  if (decoded.companyId !== companyId) {
    res.status(403).send('You are not a member of this company.');
    return;
  }
  if (!isQboFullAccess(decoded)) {
    res.status(403).send('Only Owner, Project Manager, or Accounting roles can connect QuickBooks.');
    return;
  }

  const state = Buffer.from(JSON.stringify({ companyId, uid: decoded.uid })).toString('base64');
  const authUrl = QBO_AUTH_URL + '?' + new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: 'com.intuit.quickbooks.accounting',
    state
  }).toString();
  res.redirect(authUrl);
});

// qbOAuthCallback
// ────────────────
// Intuit redirects here after approval, WITH a realmId query param
// identifying which QuickBooks company file was authorized (Intuit
// shows a company picker on its consent screen if the person has
// access to more than one - whichever they pick becomes this realmId).
// Exchanges the code for tokens and stores the refresh token in the
// locked-down quickbooksTokens collection (never client-readable),
// mirroring the googleCalendarTokens pattern above.
exports.qbOAuthCallback = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'] }).https.onRequest(async (req, res) => {
  const cfg = getQboOAuthConfig();
  if (!cfg) { res.status(500).send('QuickBooks OAuth is not configured yet.'); return; }
  const { code, state, realmId, error } = req.query;
  if (error) { res.status(400).send('Intuit denied access: ' + error + '. You can close this tab and try again.'); return; }
  if (!code || !state || !realmId) { res.status(400).send('Missing code/state/realmId from Intuit.'); return; }

  let parsed;
  try { parsed = JSON.parse(Buffer.from(state, 'base64').toString('utf8')); }
  catch (e) { res.status(400).send('Invalid state.'); return; }
  const { companyId, uid } = parsed;

  try {
    const tokenResp = await fetch(QBO_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Authorization': qboBasicAuthHeader(cfg),
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json'
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: cfg.redirectUri
      }).toString()
    });
    const tokens = await tokenResp.json();
    if (!tokenResp.ok || !tokens.refresh_token) {
      console.error('qbOAuthCallback token exchange failed:', tokens);
      res.status(500).send('QuickBooks did not return valid tokens. Please close this tab and try connecting again.');
      return;
    }

    const db = admin.firestore();
    await db.collection('companies').doc(companyId).collection('quickbooksTokens').doc('connection').set({
      accessToken: tokens.access_token, // short-lived (~1hr) - not encrypted, low value if leaked
      refreshTokenEncrypted: encryptQboToken(tokens.refresh_token), // long-lived credential - AES-256-GCM encrypted at rest
      expiresAt: Date.now() + (tokens.expires_in * 1000),
      realmId: String(realmId),
      environment: cfg.environment,
      connectedByUid: uid,
      connectedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // Non-sensitive status flag/fields the client reads directly to
    // show connection state - no tokens ever live here.
    await db.collection('companies').doc(companyId).collection('settings').doc('quickbooks').set({
      connected: true,
      realmId: String(realmId),
      environment: cfg.environment,
      connectedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    res.send('<html><body style="font-family:sans-serif;text-align:center;padding:60px"><h2>✅ QuickBooks connected</h2><p>You can close this tab and go back to JOBSpan.</p></body></html>');
  } catch (e) {
    console.error('qbOAuthCallback error:', e.message);
    res.status(500).send('Error connecting QuickBooks: ' + e.message);
  }
});

// qbDisconnect (callable)
// ────────────────────────
// Best-effort revokes the token on Intuit's side too (so it also drops
// out of "My Apps" in their account), then always clears the local
// connection regardless of whether the revoke call succeeded.
exports.qbDisconnect = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'] }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const companyId = data.companyId;
  if (!companyId || context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }
  if (!isQboFullAccess(context.auth.token)) {
    throw new functions.https.HttpsError('permission-denied', 'Only Owner, Project Manager, or Accounting can disconnect QuickBooks.');
  }

  const db = admin.firestore();
  const cfg = getQboOAuthConfig();
  const tokenRef = db.collection('companies').doc(companyId).collection('quickbooksTokens').doc('connection');
  const tokenDoc = await tokenRef.get();
  if (cfg && tokenDoc.exists && tokenDoc.data().refreshTokenEncrypted) {
    try {
      const refreshToken = decryptQboToken(tokenDoc.data().refreshTokenEncrypted);
      await fetch(QBO_REVOKE_URL, {
        method: 'POST',
        headers: { 'Authorization': qboBasicAuthHeader(cfg), 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ token: refreshToken })
      });
    } catch (e) {
      console.warn('QBO revoke call failed (continuing with local disconnect):', e.message);
    }
  }

  await tokenRef.delete();
  await db.collection('companies').doc(companyId).collection('settings').doc('quickbooks').set({ connected: false }, { merge: true });
  return { disconnected: true };
});

// ensureQboAccessToken
// ─────────────────────
// Returns a ready-to-use {accessToken, realmId, environment} for a
// company, refreshing against Intuit first if the current access token
// is expired or about to be (within 2 minutes). Intuit refresh tokens
// ROTATE on every use - the new one returned here is always re-saved,
// or the old one stops working on the next call.
async function ensureQboAccessToken(companyId) {
  const cfg = getQboOAuthConfig();
  if (!cfg) throw new Error('QuickBooks is not configured (functions.config().qbo missing).');
  const db = admin.firestore();
  const ref = db.collection('companies').doc(companyId).collection('quickbooksTokens').doc('connection');
  const doc = await ref.get();
  if (!doc.exists) throw new Error('QuickBooks is not connected for this company yet - connect it in Settings first.');
  const data = doc.data();

  if (data.expiresAt && data.expiresAt - Date.now() > 2 * 60 * 1000) {
    return { accessToken: data.accessToken, realmId: data.realmId, environment: data.environment };
  }

  const resp = await fetch(QBO_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': qboBasicAuthHeader(cfg),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: decryptQboToken(data.refreshTokenEncrypted) }).toString()
  });
  const tokens = await resp.json();
  if (!resp.ok || !tokens.access_token) {
    console.error('QBO token refresh failed:', tokens);
    throw new Error('The QuickBooks connection has expired or was revoked - please reconnect it in Settings.');
  }
  await ref.update({
    accessToken: tokens.access_token,
    // Intuit rotates the refresh token on every use - re-encrypt and
    // save the new one, or the old one stops working next time.
    refreshTokenEncrypted: tokens.refresh_token ? encryptQboToken(tokens.refresh_token) : data.refreshTokenEncrypted,
    expiresAt: Date.now() + (tokens.expires_in * 1000)
  });
  return { accessToken: tokens.access_token, realmId: data.realmId, environment: data.environment };
}

// Thin wrapper for calling Intuit's Accounting API v3. Captures the
// intuit_tid response header on every call - Intuit's own support
// recommends logging this, since it's the fastest way for their team
// to look up exactly what happened on their end for a given request.
async function qboFetch(companyId, method, path, body) {
  const { accessToken, realmId, environment } = await ensureQboAccessToken(companyId);
  const url = `${qboApiBase(environment)}/v3/company/${realmId}/${path}`;
  const resp = await fetch(url, {
    method,
    headers: {
      'Authorization': 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const intuitTid = resp.headers.get('intuit_tid');
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = json?.Fault?.Error?.[0]?.Message || json?.Fault?.Error?.[0]?.Detail || resp.statusText;
    console.error('QuickBooks API error', { companyId, path, status: resp.status, intuitTid, msg });
    throw new Error(`QuickBooks API error: ${msg}${intuitTid ? ` (intuit_tid: ${intuitTid})` : ''}`);
  }
  return json;
}

// Escapes single quotes for QBO's SQL-like query language (their docs
// call it "Data Service query language" - backslash-escape, not '').
function qboEsc(str) { return String(str || '').replace(/'/g, "\\'"); }

// getDefaultQboItemId
// ────────────────────
// See the v1 simplification note at the top of this section - caches
// the chosen Item's Id on settings/quickbooks after the first lookup
// so every subsequent push skips the query.
// QBO_REALM_V1 (Travis 12/4/26): JTXD moved to a brand-new QuickBooks
// company. Every QuickBooks Id JobsMetrix saved belongs to one company
// (realm), so each cached Id now carries its realm and is ignored when
// the connected company is a different one.
async function qboRealm(companyId) { return String((await ensureQboAccessToken(companyId)).realmId || ''); }
async function getDefaultQboItemId(companyId) {
  const db = admin.firestore();
  const cfgRef = db.collection('companies').doc(companyId).collection('settings').doc('quickbooks');
  const cfgDoc = await cfgRef.get();
  const realm = await qboRealm(companyId);
  if (cfgDoc.exists && cfgDoc.data().defaultItemId && cfgDoc.data().defaultItemRealm === realm) return cfgDoc.data().defaultItemId;

  const result = await qboFetch(companyId, 'GET',
    `query?query=${encodeURIComponent("SELECT * FROM Item WHERE Type IN ('Service','NonInventory') MAXRESULTS 1")}`);
  const item = result?.QueryResponse?.Item?.[0];
  if (!item) throw new Error('No usable Item found in QuickBooks to bill against - create at least one Service item in QuickBooks first, then try again.');
  await cfgRef.set({ defaultItemId: item.Id, defaultItemName: item.Name, defaultItemRealm: realm }, { merge: true });
  return item.Id;
}

// ensureQboCustomer
// ──────────────────
// Find-or-create the QBO Customer for a JOBSpan customer record.
// Matches by DisplayName first (covers a customer already created
// manually in QBO, or by an earlier push), otherwise creates a new
// one. Stores the QBO Id back on the JOBSpan customer doc so every
// future job for that same customer reuses it instead of duplicating.
async function ensureQboCustomer(companyId, customerId) {
  const db = admin.firestore();
  const custRef = db.collection('companies').doc(companyId).collection('customers').doc(customerId);
  const custDoc = await custRef.get();
  if (!custDoc.exists) throw new Error('Customer record not found for this job - open the job and confirm it has a linked Customer.');
  const cust = custDoc.data();
  const realm = await qboRealm(companyId);
  if (cust.qbCustomerId && cust.qbRealmId === realm) return cust.qbCustomerId;

  const name = cust.name || 'Unknown Customer';
  const existing = await qboFetch(companyId, 'GET',
    `query?query=${encodeURIComponent(`SELECT * FROM Customer WHERE DisplayName = '${qboEsc(name)}'`)}`);
  const found = existing?.QueryResponse?.Customer?.[0];
  if (found) {
    await custRef.update({ qbCustomerId: found.Id, qbRealmId: realm });
    return found.Id;
  }

  const payload = { DisplayName: name };
  if (cust.email) payload.PrimaryEmailAddr = { Address: cust.email };
  if (cust.phone) payload.PrimaryPhone = { FreeFormNumber: cust.phone };
  if (cust.address) payload.BillAddr = { Line1: cust.address };
  const created = await qboFetch(companyId, 'POST', 'customer', payload);
  const qbId = created?.Customer?.Id;
  if (!qbId) throw new Error('QuickBooks did not return a Customer Id.');
  await custRef.update({ qbCustomerId: qbId, qbRealmId: realm });
  return qbId;
}

// QBO_JOBS_V1 (Travis 12/4/26): each signed job becomes a QuickBooks
// sub-customer (a "Project"-style job under the customer) so Home Depot
// and other charges can be tagged to the job in QuickBooks. Name =
// "<street address> - <job number>" (unique; QuickBooks requires it).
// A job with no linked Customer record gets its parent by the job's
// client name. Returns the sub-customer Id; invoices and estimates use it.
async function ensureQboParentByName(companyId, name, job) {
  const nm = (name || 'Unknown Customer').slice(0, 100);
  const ex = await qboFetch(companyId, 'GET', `query?query=${encodeURIComponent(`SELECT * FROM Customer WHERE DisplayName = '${qboEsc(nm)}'`)}`);
  const f = ex?.QueryResponse?.Customer?.[0]; if (f) return f.Id;
  const payload = { DisplayName: nm };
  if (job.email) payload.PrimaryEmailAddr = { Address: job.email };
  if (job.phone) payload.PrimaryPhone = { FreeFormNumber: job.phone };
  const c = await qboFetch(companyId, 'POST', 'customer', payload);
  if (!c?.Customer?.Id) throw new Error('QuickBooks did not return a Customer Id.');
  return c.Customer.Id;
}
async function ensureQboJob(companyId, jobId) {
  const db = admin.firestore();
  const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
  const jd = await jobRef.get(); if (!jd.exists) throw new Error('Job not found.');
  const job = jd.data(); const realm = await qboRealm(companyId);
  if (job.qbJobId && job.qbJobRealm === realm) return job.qbJobId;
  let parentId = null;
  if (job.customerId) { try { parentId = await ensureQboCustomer(companyId, job.customerId); } catch (e) { parentId = null; } }
  if (!parentId) parentId = await ensureQboParentByName(companyId, job.client || job.name, job);
  const street = String(job.address || job.name || 'Job').split(',')[0].trim();
  const display = `${street} - ${job.jobNumber || jobId.slice(-6)}`.replace(/[:\t\n]/g, ' ').slice(0, 100);
  const ex = await qboFetch(companyId, 'GET', `query?query=${encodeURIComponent(`SELECT * FROM Customer WHERE DisplayName = '${qboEsc(display)}'`)}`);
  let id = ex?.QueryResponse?.Customer?.[0]?.Id;
  if (!id) {
    const payload = { DisplayName: display, Job: true, ParentRef: { value: parentId }, BillWithParent: true };
    if (job.address) payload.BillAddr = { Line1: job.address };
    if (job.email) payload.PrimaryEmailAddr = { Address: job.email };
    const c = await qboFetch(companyId, 'POST', 'customer', payload);
    id = c?.Customer?.Id;
    if (!id) throw new Error('QuickBooks did not return a job Id.');
  }
  await jobRef.update({ qbJobId: id, qbJobName: display, qbJobRealm: realm, qbJobSyncedAt: admin.firestore.FieldValue.serverTimestamp() });
  return id;
}
const QBO_SOLD_STATUSES = ['Awaiting Deposit', 'To Be Scheduled', 'Permitting', 'Scheduled', 'In Progress', 'Customer Inspection', 'Occupancy Inspection', 'Inspection Pending', 'Complete'];
async function qboConnected(companyId) {
  const d = await admin.firestore().collection('companies').doc(companyId).collection('quickbooksTokens').doc('connection').get();
  return d.exists && !!d.data().refreshTokenEncrypted;
}

// ensureQboEstimate
// ──────────────────
// Pushes the job's latest proposal (if any, and if not already pushed)
// as a QBO Estimate. A missing proposal isn't fatal - Invoice push
// still proceeds without one (e.g. a handshake deal with no formal
// estimate on file).
async function ensureQboEstimate(companyId, jobId, qbCustomerId) {
  const db = admin.firestore();
  const propSnap = await db.collection('companies').doc(companyId).collection('jobs').doc(jobId)
    .collection('proposals').orderBy('version', 'desc').limit(1).get();
  if (propSnap.empty) return null;
  const propDoc = propSnap.docs[0];
  const prop = propDoc.data();
  const _realmE = await qboRealm(companyId);
  if (prop.qbEstimateId && prop.qbRealmId === _realmE) return prop.qbEstimateId;

  const itemId = await getDefaultQboItemId(companyId);

  // Build one QBO Line per subgroup (catBlock), matching exactly how the
  // proposal PDF itself is organized (Room -> Subgroup -> price) --
  // e.g. "Living room: Ceiling Fan Install", "Exterior: Doors & Windows" --
  // rather than one lump total. This is real proposal data
  // (prop.snapshot.rooms), not a re-derivation -- same shape
  // computeProposalData() builds client-side for the PDF/email.
  const snapshot = prop.snapshot || { rooms: [], grandTotal: 0 };
  const lines = [];
  (snapshot.rooms || []).forEach(room => {
    (room.catBlocks || []).forEach(block => {
      if (!block.price || block.price <= 0) return;
      lines.push({
        Amount: block.price,
        DetailType: 'SalesItemLineDetail',
        Description: `${room.name} — ${block.label}`,
        SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: block.price },
      });
    });
    (room.directBlocks || []).forEach(block => {
      if (!block.price || block.price <= 0) return;
      lines.push({
        Amount: block.price,
        DetailType: 'SalesItemLineDetail',
        Description: `${room.name} — ${block.label}`,
        SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: block.price },
      });
    });
  });

  // Fallback for a proposal with no itemized rooms recorded (shouldn't
  // normally happen, but never send QBO a zero-line Estimate) -- same
  // single lump-sum line this function used before.
  if (!lines.length) {
    const total = snapshot.grandTotal || 0;
    lines.push({
      Amount: total,
      DetailType: 'SalesItemLineDetail',
      Description: 'JOBSpan Estimate',
      SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: total },
    });
  }

  const payload = { CustomerRef: { value: qbCustomerId }, Line: lines };
  const created = await qboFetch(companyId, 'POST', 'estimate', payload);
  const qbId = created?.Estimate?.Id;
  if (qbId) await propDoc.ref.update({ qbEstimateId: qbId, qbRealmId: _realmE });
  return qbId;
}

// qbPushEstimate (callable)
// ─────────────────────────
// Standalone "Send to QuickBooks" button for a proposal -- pushes the
// itemized Estimate immediately, independent of ever creating an
// invoice. Previously ensureQboEstimate only ran as a side effect of
// qbCreateInvoice, so there was no way to get a proposal into QBO
// until the first draw was invoiced. Same auth pattern as qbCreateInvoice.
exports.qbPushEstimate = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'] }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId, jobId } = data;
  if (!companyId || !jobId) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing companyId/jobId.');
  }
  if (context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }
  if (!isQboInvoiceAccess(context.auth.token)) {
    throw new functions.https.HttpsError('permission-denied', 'Only Owner, Project Manager, Accounting, or Office Manager can send to QuickBooks.');
  }

  const db = admin.firestore();
  const jobDoc = await db.collection('companies').doc(companyId).collection('jobs').doc(jobId).get();
  if (!jobDoc.exists) throw new functions.https.HttpsError('not-found', 'Job not found.');
  const job = jobDoc.data();
  try {
    const qbCustomerId = await ensureQboJob(companyId, jobId); // QBO_JOBS_V1
    const qbEstimateId = await ensureQboEstimate(companyId, jobId, qbCustomerId);
    if (!qbEstimateId) {
      throw new Error('No proposal found for this job to push.');
    }
    return { success: true, qbEstimateId };
  } catch (e) {
    console.error('qbPushEstimate failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

// qbCreateInvoice (callable)
// ───────────────────────────
// The button Travis clicks: "Push to QuickBooks" on an invoice.
// Cascades Customer -> Estimate -> Invoice -> Payment in order, each
// step skipped if already done, and returns the QBO Invoice Id so the
// button can confirm success.
// Core QBO sync logic, extracted out of qbCreateInvoice so it can be
// reused by both the manual "Push to QuickBooks" button (qbCreateInvoice,
// which wraps this with auth checks) and the Stripe payment webhook
// (which has no user context to check auth against - Stripe calls it
// directly, not the client). Never had any context.auth dependency to
// begin with, so this extraction is behavior-preserving.
async function syncInvoiceToQbo(companyId, jobId, invoiceId) {
  const db = admin.firestore();
  const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
  const invRef = jobRef.collection('invoices').doc(invoiceId);
  const [jobDoc, invDoc] = await Promise.all([jobRef.get(), invRef.get()]);
  if (!jobDoc.exists) throw new Error('Job not found.');
  if (!invDoc.exists) throw new Error('Invoice not found.');
  const job = jobDoc.data();
  const inv = invDoc.data();

  // 1. Customer: the job's own sub-customer under its customer (QBO_JOBS_V1)
  const qbCustomerId = await ensureQboJob(companyId, jobId);

  // 2. Estimate (best-effort - a missing proposal doesn't block the invoice)
  try { await ensureQboEstimate(companyId, jobId, qbCustomerId); }
  catch (e) { console.warn('QBO Estimate push skipped:', e.message); }

  // 3. Invoice
  const itemId = await getDefaultQboItemId(companyId);
  const total = inv.total || 0;
  const _realmI = await qboRealm(companyId);
  let qbInvoiceId = inv.qbRealmId === _realmI ? inv.qbInvoiceId : null;
  if (qbInvoiceId) {
    // Updating requires the current SyncToken - QBO rejects updates
    // without the exact token it last handed out (optimistic locking).
    const current = await qboFetch(companyId, 'GET', `invoice/${qbInvoiceId}`);
    const syncToken = current?.Invoice?.SyncToken;
    const updated = await qboFetch(companyId, 'POST', 'invoice?include=invoiceLink&minorversion=75', {
      Id: qbInvoiceId,
      SyncToken: syncToken,
      sparse: true,
      CustomerRef: { value: qbCustomerId },
      AllowOnlineCreditCardPayment: true, AllowOnlineACHPayment: true,
      ...((job.email || job.clientEmail) ? { BillEmail: { Address: job.email || job.clientEmail } } : {}),
      ...(secondEmail(job.email2, job.email) ? { BillEmailCc: { Address: secondEmail(job.email2, job.email) } } : {}), // SECOND_EMAIL_V1
      Line: [{
        Amount: total,
        DetailType: 'SalesItemLineDetail',
        Description: job.name || 'JOBSpan Invoice',
        SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: total }
      }]
    });
    // Backfills qbPaymentLink for invoices pushed before this field
    // existed, or if QuickBooks Payments was only just enabled.
    const linkNow = updated?.Invoice?.InvoiceLink || current?.Invoice?.InvoiceLink;
    if (linkNow) await invRef.update({ qbPaymentLink: linkNow });
  } else {
    const created = await qboFetch(companyId, 'POST', 'invoice?include=invoiceLink&minorversion=75', {
      CustomerRef: { value: qbCustomerId },
      DueDate: inv.dueDate || undefined,
      // QBO_PAYLINK_V1: let the customer pay this invoice online through
      // QuickBooks Payments (card + bank), and give it the customer email
      // QuickBooks needs before it hands out the invoice's pay link.
      AllowOnlineCreditCardPayment: true, AllowOnlineACHPayment: true,
      ...((job.email || job.clientEmail) ? { BillEmail: { Address: job.email || job.clientEmail } } : {}),
      ...(secondEmail(job.email2, job.email) ? { BillEmailCc: { Address: secondEmail(job.email2, job.email) } } : {}), // SECOND_EMAIL_V1
      DocNumber: (inv.number || '').slice(0, 21) || undefined,
      Line: [{
        Amount: total,
        DetailType: 'SalesItemLineDetail',
        Description: job.name || 'JOBSpan Invoice',
        SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: total }
      }]
    });
    qbInvoiceId = created?.Invoice?.Id;
    if (!qbInvoiceId) throw new Error('QuickBooks did not return an Invoice Id.');
    // InvoiceLink is QuickBooks' own hosted, secure payment page for
    // this invoice - only present when QuickBooks Payments is active
    // on the connected company. Stored separately from the manual
    // paymentLink field (never overwritten) - the client falls back
    // to this automatically only when paymentLink is blank.
    const update = { qbInvoiceId, qbRealmId: _realmI };
    if (created?.Invoice?.InvoiceLink) update.qbPaymentLink = created.Invoice.InvoiceLink;
    await invRef.update(update);
  }

  // 4. Payment - only the un-recorded delta, so re-pushing the same
  // invoice after a partial payment never double-counts. Re-reads the
  // invoice doc here since amtPaid may have just been updated by the
  // caller (e.g. the Stripe webhook) moments before calling this.
  const freshInv = (await invRef.get()).data();
  const amtPaid = freshInv.amtPaid || 0;
  const lastSynced = freshInv.qbLastSyncedAmtPaid || 0;
  // QBO_PAYMENT_PULL_V1: never record more than QuickBooks says is still
  // owed -- if the customer already paid through the QuickBooks pay link,
  // the money is in QuickBooks and must not be entered a second time.
  let qbBalance = null;
  if (amtPaid > lastSynced) {
    try { const q = await qboFetch(companyId, 'GET', `invoice/${qbInvoiceId}`); qbBalance = Number(q?.Invoice?.Balance); } catch (e) { qbBalance = null; }
  }
  if (amtPaid > lastSynced && qbBalance !== null && !isNaN(qbBalance) && qbBalance <= 0.009) {
    await invRef.update({ qbLastSyncedAmtPaid: amtPaid });
  } else if (amtPaid > lastSynced) {
    const deltaAmt = (qbBalance !== null && !isNaN(qbBalance)) ? Math.min(amtPaid - lastSynced, qbBalance) : amtPaid - lastSynced;
    const createdPayment = await qboFetch(companyId, 'POST', 'payment', {
      CustomerRef: { value: qbCustomerId },
      TotalAmt: deltaAmt,
      Line: [{ Amount: deltaAmt, LinkedTxn: [{ TxnId: qbInvoiceId, TxnType: 'Invoice' }] }]
    });
    const qbPaymentId = createdPayment?.Payment?.Id;
    await invRef.update({
      qbLastSyncedAmtPaid: amtPaid,
      qbPaymentIds: admin.firestore.FieldValue.arrayUnion(qbPaymentId)
    });
  }

  // QBO_PAYLINK_V1: hand back QuickBooks' own pay page for this invoice.
  let qbPaymentLink = freshInv.qbPaymentLink || '';
  if (!qbPaymentLink || freshInv.qbRealmId !== _realmI) {
    try {
      const g = await qboFetch(companyId, 'GET', `invoice/${qbInvoiceId}?include=invoiceLink&minorversion=75`);
      qbPaymentLink = g?.Invoice?.InvoiceLink || '';
      if (qbPaymentLink) await invRef.update({ qbPaymentLink });
    } catch (e) { console.warn('QuickBooks pay link lookup failed:', e.message); }
  }
  return { success: true, qbInvoiceId, qbPaymentLink };
}

// ════════════════════════════════════════════════════
// ── QuickBooks -> JOBSMETRIX payment sync (QBO_PAYMENT_PULL_V1, 2026-10-11)
// ════════════════════════════════════════════════════
// Invoices go out with QuickBooks Payments' own pay link (qbPaymentLink).
// When a customer pays there, QuickBooks knows -- JOBSMETRIX didn't, so
// the invoice stayed unpaid, the deposit gate stayed shut, and the P/L
// missed the cash. This reads every pushed, not-fully-paid invoice back
// from QuickBooks (Balance vs TotalAmt) and records whatever was paid
// there. Runs when an owner opens JOBSMETRIX (every 15 min while it's
// open), on the Pipeline tab refresh, on a job's Invoices tab, and on
// the "Check QuickBooks for payments" button. No Intuit webhook setup
// needed. Payments recorded here set qbLastSyncedAmtPaid too, so the
// push in syncInvoiceToQbo never sends them back to QuickBooks twice.
const QBO_PULL_EARLY_STATUSES = ['New Lead', 'Appointment Set', 'Needs Estimate', 'Building Estimate', 'Submitted', 'Awaiting Deposit'];

// QBO_INVOICE_IMPORT_V1 (2026-10-14). Travis makes most invoices directly
// in QuickBooks, not in JOBSMETRIX, so the payment pull below (which only
// follows invoices JOBSMETRIX created) never saw them. This pulls every
// QuickBooks invoice changed in the last 180 days (or since the last run),
// and for any JOBSMETRIX doesn't already have, finds the job by CUSTOMER
// NAME (how Travis identifies jobs in QuickBooks). Exactly one open job for
// that customer -> the invoice is added to that job. None, or several ->
// it waits in qbUnmatchedInvoices for the owner to pick the job.
function qboNormName(s) {
  return String(s || '').toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(llc|inc|co|corp|company|the)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function qboInvoiceToDoc(q, jobId) {
  const today = new Date().toISOString().split('T')[0];
  const total = Number(q.TotalAmt) || 0;
  const bal = Number(q.Balance) || 0;
  const paid = Math.round((total - bal) * 100) / 100;
  let status = 'Sent';
  if (total > 0 && bal <= 0.009) status = 'Paid';
  else if (paid > 0.009) status = 'Partial';
  else if (q.DueDate && q.DueDate < today) status = 'Overdue';
  const lineItems = (q.Line || [])
    .filter(l => l.DetailType === 'SalesItemLineDetail' || l.DetailType === 'DescriptionOnly')
    .map(l => {
      const d = l.SalesItemLineDetail || {};
      const qty = Number(d.Qty) || 1;
      const rate = d.UnitPrice != null ? Number(d.UnitPrice) : (Number(l.Amount) || 0) / qty;
      return { desc: l.Description || (d.ItemRef && d.ItemRef.name) || '', qty, rate: Math.round(rate * 100) / 100 };
    })
    .filter(li => li.desc || li.rate);
  const subtotal = lineItems.reduce((s, li) => s + li.qty * li.rate, 0);
  const tax = Number(q.TxnTaxDetail && q.TxnTaxDetail.TotalTax) || 0;
  const doc = {
    number: q.DocNumber || '',
    type: 'Progress',
    date: q.TxnDate || today,
    dueDate: q.DueDate || '',
    status,
    lineItems,
    subtotal: Math.round(subtotal * 100) / 100,
    taxRate: subtotal > 0 ? Math.round(tax / subtotal * 10000) / 100 : 0,
    taxAmt: tax,
    total,
    amtPaid: paid,
    qbLastSyncedAmtPaid: paid,
    paymentMethod: paid > 0 ? 'QuickBooks' : '',
    notes: q.CustomerMemo && q.CustomerMemo.value ? q.CustomerMemo.value : '',
    qbInvoiceId: q.Id,
    qbCustomerName: (q.CustomerRef && q.CustomerRef.name) || '',
    qbPaymentLink: q.InvoiceLink || '',
    source: 'quickbooks',
    jobId,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedBy: 'QuickBooks (import)',
  };
  if (status === 'Paid') doc.paidDate = q.MetaData && q.MetaData.LastUpdatedTime ? q.MetaData.LastUpdatedTime.slice(0, 10) : today;
  return doc;
}

async function importQboInvoices(companyId) {
  const db = admin.firestore();
  const coRef = db.collection('companies').doc(companyId);
  const settingsRef = coRef.collection('settings').doc('quickbooks');
  const settings = (await settingsRef.get()).data() || {};
  const sinceMs = settings.lastInvoiceImportAt ? settings.lastInvoiceImportAt - 24 * 3600 * 1000 : Date.now() - 180 * 24 * 3600 * 1000;
  const since = new Date(sinceMs).toISOString().slice(0, 19) + 'Z';
  const startedAt = Date.now();

  // Every invoice JOBSMETRIX already knows about, by QuickBooks Id.
  const jobsSnap = await coRef.collection('jobs').get();
  const known = new Set();
  const jobs = [];
  await Promise.all(jobsSnap.docs.map(async jd => {
    const j = jd.data();
    if (!j.archived) jobs.push({ id: jd.id, ref: jd.ref, ...j });
    const inv = await jd.ref.collection('invoices').get();
    inv.forEach(d => { const x = d.data(); if (x.qbInvoiceId) known.add(String(x.qbInvoiceId)); });
  }));
  const unmatchedSnap = await coRef.collection('qbUnmatchedInvoices').get();
  const unmatchedIds = new Set(unmatchedSnap.docs.map(d => d.id));

  // Jobs by customer name; closed-lost jobs never take an invoice.
  const byName = {};
  jobs.forEach(j => {
    if (j.status === 'Closed Lost') return;
    const k = qboNormName(j.client);
    if (!k) return;
    (byName[k] = byName[k] || []).push(j);
  });

  const qInvoices = [];
  for (let start = 1; start < 5000; start += 500) {
    const q = `SELECT * FROM Invoice WHERE MetaData.LastUpdatedTime >= '${since}' ORDERBY MetaData.LastUpdatedTime STARTPOSITION ${start} MAXRESULTS 500`;
    const r = await qboFetch(companyId, 'GET', `query?query=${encodeURIComponent(q)}`);
    const page = (r && r.QueryResponse && r.QueryResponse.Invoice) || [];
    qInvoices.push(...page);
    if (page.length < 500) break;
  }

  const imported = [], unmatched = [];
  for (const q of qInvoices) {
    const id = String(q.Id);
    if (known.has(id)) continue;
    const custName = (q.CustomerRef && q.CustomerRef.name) || '';
    const key = qboNormName(custName);
    let cands = byName[key] || [];
    // More than one job for the customer: prefer the ones still open.
    if (cands.length > 1) {
      const open = cands.filter(j => j.status !== 'Closed Completed');
      if (open.length) cands = open;
    }
    if (cands.length === 1) {
      const job = cands[0];
      await job.ref.collection('invoices').add(qboInvoiceToDoc(q, job.id));
      if (unmatchedIds.has(id)) await coRef.collection('qbUnmatchedInvoices').doc(id).delete().catch(() => {});
      const today = new Date().toISOString().split('T')[0];
      await job.ref.collection('logs').add({
        date: today, type: 'invoice_imported', userName: 'QuickBooks (auto)', companyId,
        notes: `QuickBooks invoice ${q.DocNumber || ''} for $${(Number(q.TotalAmt) || 0).toFixed(2)} added from QuickBooks`.replace('  ', ' '),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
      imported.push({ jobId: job.id, jobName: job.address || job.name || '', number: q.DocNumber || '', total: Number(q.TotalAmt) || 0 });
    } else {
      await coRef.collection('qbUnmatchedInvoices').doc(id).set({
        qbInvoiceId: id, number: q.DocNumber || '', customerName: custName,
        date: q.TxnDate || '', total: Number(q.TotalAmt) || 0, balance: Number(q.Balance) || 0,
        candidateJobIds: cands.map(j => j.id),
        reason: cands.length ? 'More than one open job for this customer' : 'No job with this customer name',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      unmatched.push({ number: q.DocNumber || '', customerName: custName });
    }
  }
  await settingsRef.set({ lastInvoiceImportAt: startedAt, lastInvoiceImportCount: imported.length }, { merge: true }).catch(() => {});
  return { imported, unmatched: unmatched.length };
}

async function pullQboPayments(companyId) {
  const db = admin.firestore();
  const _realmP = await qboRealm(companyId);
  // QBO_INVOICE_IMPORT_V1: bring in invoices made directly in QuickBooks
  // first, so their payments are picked up by the pull below too.
  let importResult = { imported: [], unmatched: 0 };
  try { importResult = await importQboInvoices(companyId); }
  catch (e) { console.error('QuickBooks invoice import failed:', e.message); importResult.error = e.message; }
  const jobsSnap = await db.collection('companies').doc(companyId).collection('jobs').get();
  const targets = [];
  await Promise.all(jobsSnap.docs.map(async jd => {
    const job = jd.data();
    if (job.status === 'Closed Lost') return;
    const invSnap = await jd.ref.collection('invoices').get();
    invSnap.forEach(d => {
      const inv = d.data();
      if (!inv.qbInvoiceId || inv.status === 'Paid' || inv.status === 'Void') return;
      if (inv.qbRealmId !== _realmP) return; // QBO_REALM_V1: an Id from the old QuickBooks company
      if ((Number(inv.total) || 0) - (Number(inv.amtPaid) || 0) <= 0.009) return;
      targets.push({ jobRef: jd.ref, jobId: jd.id, job, invRef: d.ref, invId: d.id, inv });
    });
  }));
  const updated = [];
  for (let i = 0; i < targets.length; i += 30) {
    const chunk = targets.slice(i, i + 30);
    const ids = chunk.map(t => `'${qboEsc(t.inv.qbInvoiceId)}'`).join(',');
    const result = await qboFetch(companyId, 'GET',
      `query?query=${encodeURIComponent(`SELECT * FROM Invoice WHERE Id IN (${ids}) MAXRESULTS 30`)}`);
    const byId = {};
    (result?.QueryResponse?.Invoice || []).forEach(q => { byId[q.Id] = q; });
    for (const t of chunk) {
      const q = byId[t.inv.qbInvoiceId];
      if (!q) continue;
      const qTotal = Number(q.TotalAmt) || 0, qBal = Number(q.Balance) || 0;
      const paidInQbo = Math.round((qTotal - qBal) * 100) / 100;
      const total = Number(t.inv.total) || 0;
      const had = Number(t.inv.amtPaid) || 0;
      if (paidInQbo <= had + 0.009) continue;
      const newPaid = Math.min(total || paidInQbo, paidInQbo);
      const amountNow = Math.round((newPaid - had) * 100) / 100;
      const full = newPaid >= total - 0.009;
      const today = new Date().toISOString().split('T')[0];
      const upd = {
        amtPaid: newPaid,
        qbLastSyncedAmtPaid: Math.max(Number(t.inv.qbLastSyncedAmtPaid) || 0, paidInQbo),
        status: full ? 'Paid' : 'Partial',
        paymentMethod: 'QuickBooks Payments',
        qbPaymentPulledAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (full) upd.paidDate = today;
      await t.invRef.update(upd);
      const amtStr = amountNow.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      await t.jobRef.collection('logs').add({
        date: today,
        notes: `Invoice ${t.inv.number || ''} ${full ? 'paid' : 'partly paid'} in QuickBooks — $${amtStr}`.replace('  ', ' '),
        type: 'invoice_paid', userName: 'QuickBooks (auto)', companyId,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
      // Same forward-only advance the manual Mark Paid does.
      if (QBO_PULL_EARLY_STATUSES.includes(t.job.status)) {
        await t.jobRef.update({ status: 'To Be Scheduled', statusDate: today, updatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: 'QuickBooks (auto)' }).catch(() => {});
      }
      updated.push({ jobId: t.jobId, invoiceId: t.invId, number: t.inv.number || '', jobName: t.job.address || t.job.name || '', amount: amountNow, full });
    }
  }
  await db.collection('companies').doc(companyId).collection('settings').doc('quickbooks')
    .set({ lastPaymentPullAt: Date.now(), lastPaymentPullChecked: targets.length }, { merge: true }).catch(() => {});
  return { checked: targets.length, updated, imported: importResult.imported, unmatched: importResult.unmatched, importError: importResult.error || null };
}

exports.qbSyncPayments = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId } = data || {};
  if (!companyId || context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }
  try {
    return await pullQboPayments(companyId);
  } catch (e) {
    console.error('qbSyncPayments failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

// QBO_INVOICE_IMPORT_V1: owner picks the job for a QuickBooks invoice the
// import couldn't place on its own.
exports.qbAssignInvoice = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 60 }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId, qbInvoiceId, jobId, ignore } = data || {};
  if (!companyId || !qbInvoiceId || context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }
  if (!isQboInvoiceAccess(context.auth.token)) {
    throw new functions.https.HttpsError('permission-denied', 'Only Owner, Project Manager, or Accounting can do this.');
  }
  const coRef = admin.firestore().collection('companies').doc(companyId);
  const umRef = coRef.collection('qbUnmatchedInvoices').doc(String(qbInvoiceId));
  if (ignore) { await umRef.set({ ignored: true }, { merge: true }); return { ok: true, ignored: true }; }
  if (!jobId) throw new functions.https.HttpsError('invalid-argument', 'Pick a job.');
  try {
    const r = await qboFetch(companyId, 'GET', `invoice/${encodeURIComponent(qbInvoiceId)}`);
    const q = r && r.Invoice;
    if (!q) throw new Error('QuickBooks invoice not found');
    const jobRef = coRef.collection('jobs').doc(jobId);
    const dup = await jobRef.collection('invoices').where('qbInvoiceId', '==', String(q.Id)).limit(1).get();
    if (dup.empty) await jobRef.collection('invoices').add(qboInvoiceToDoc(q, jobId));
    await umRef.delete().catch(() => {});
    return { ok: true };
  } catch (e) {
    console.error('qbAssignInvoice failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

exports.qbCreateInvoice = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'] }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId, jobId, invoiceId } = data;
  if (!companyId || !jobId || !invoiceId) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing companyId/jobId/invoiceId.');
  }
  if (context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }
  if (!isQboInvoiceAccess(context.auth.token)) {
    throw new functions.https.HttpsError('permission-denied', 'Only Owner, Project Manager, Accounting, or Office Manager can send to QuickBooks.');
  }

  try {
    return await syncInvoiceToQbo(companyId, jobId, invoiceId);
  } catch (e) {
    console.error('qbCreateInvoice failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

// ════════════════════════════════════════════════════
// ── Xero (XERO_V1, 2026-10-22) ───────────────────────
// ════════════════════════════════════════════════════
// Xero replaces QuickBooks as the books. Same shape as the QuickBooks
// connection above: one company-wide connection, tokens encrypted at rest
// (same AES-256-GCM key) in companies/{id}/xeroTokens/connection which the
// security rules never let a client read, and a plain status doc at
// settings/xero the client reads to show "Connected".
//
// What it does:
//  - Set up (one click): makes the income/cost accounts JOBSMETRIX books to,
//    a "Stripe" bank account for card payments, and a "Job" tracking
//    category so every Xero line carries the job number.
//  - Invoices: each JOBSMETRIX invoice goes to Xero with the SAME number,
//    the job number as Reference, each line split into labor and materials
//    by the job's labor share, tagged to the job.
//  - Payments both ways: a payment JOBSMETRIX records (Stripe link, check,
//    cash) is applied to the Xero invoice; a payment made on Xero's own pay
//    page is read back into JOBSMETRIX (every 30 min, and on demand), which
//    also moves a deposit-waiting job to To Be Scheduled.
const XERO_AUTH_URL = 'https://login.xero.com/identity/connect/authorize';
const XERO_TOKEN_URL = 'https://identity.xero.com/connect/token';
const XERO_REVOKE_URL = 'https://identity.xero.com/connect/revocation';
const XERO_CONNECTIONS_URL = 'https://api.xero.com/connections';
const XERO_API = 'https://api.xero.com/api.xro/2.0';
const XERO_REDIRECT_URI = 'https://us-central1-kytrac-72d91.cloudfunctions.net/xeroOAuthCallback';
const XERO_SECRETS = ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET', 'QBO_TOKEN_ENCRYPTION_KEY'];
// Apps created after 2 March 2026 must ask for Xero's granular scopes.
const XERO_SCOPES = 'offline_access openid profile email accounting.invoices accounting.payments accounting.banktransactions accounting.contacts accounting.settings accounting.attachments';
const XERO_SCOPES_LEGACY = 'offline_access openid profile email accounting.transactions accounting.contacts accounting.settings accounting.attachments';
// The accounts JOBSMETRIX books to. Found by name first; created with the
// first free code at or after `code` if missing.
const XERO_ACCOUNTS = [
  { key: 'jobIncome', name: 'Job Income', type: 'REVENUE', code: '4000' },
  { key: 'laborIncome', name: 'Labor Income', type: 'REVENUE', code: '4010' },
  { key: 'materialsIncome', name: 'Materials Income', type: 'REVENUE', code: '4020' },
  { key: 'materialsCost', name: 'Materials Cost', type: 'DIRECTCOSTS', code: '5010' },
  { key: 'subLabor', name: 'Subcontractor Labor', type: 'DIRECTCOSTS', code: '5020' },
  { key: 'permits', name: 'Permits & Dumpsters', type: 'DIRECTCOSTS', code: '5030' },
  { key: 'cardFees', name: 'Card Processing Fees', type: 'EXPENSE', code: '6010' },
];

function getXeroConfig() {
  // Trim stray spaces/newlines/quotes picked up when pasting into Secret Manager.
  const clean = v => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
  const clientId = clean(process.env.XERO_CLIENT_ID);
  const clientSecret = clean(process.env.XERO_CLIENT_SECRET);
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret, redirectUri: XERO_REDIRECT_URI };
}
function xeroBasicAuth(cfg) {
  return 'Basic ' + Buffer.from(cfg.clientId + ':' + cfg.clientSecret).toString('base64');
}
function xeroRef(companyId) {
  return admin.firestore().collection('companies').doc(companyId).collection('xeroTokens').doc('connection');
}
function xeroStatusRef(companyId) {
  return admin.firestore().collection('companies').doc(companyId).collection('settings').doc('xero');
}
function xeroPage(title, msg, ok) {
  return `<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:sans-serif;text-align:center;padding:60px 20px"><h2>${ok ? '✅' : '⚠️'} ${title}</h2><p>${msg}</p><p style="color:#666">You can close this tab and go back to JOBSMETRIX.</p></body></html>`;
}

exports.xeroOAuthStart = functions.runWith({ secrets: XERO_SECRETS }).https.onRequest(async (req, res) => {
  return res.status(410).send('Xero has been turned off. JobsMetrix uses QuickBooks for invoices and payments.'); // PAYMENTS_QBO_ONLY_V1
  const cfg = getXeroConfig();
  if (!cfg) { res.status(500).send(xeroPage('Xero is not set up yet', 'XERO_CLIENT_ID / XERO_CLIENT_SECRET are missing from Secret Manager.', false)); return; }
  const idToken = req.query.token;
  const companyId = req.query.companyId;
  if (!idToken || !companyId) { res.status(400).send('Missing token or companyId'); return; }
  let decoded;
  try { decoded = teamToken(await admin.auth().verifyIdToken(String(idToken))); }
  catch (e) { res.status(401).send(xeroPage('Session expired', 'Reload JOBSMETRIX and try again.', false)); return; }
  if (decoded.companyId !== companyId) { res.status(403).send('You are not a member of this company.'); return; }
  if (!isQboFullAccess(decoded)) { res.status(403).send(xeroPage('Not allowed', 'Only Owner, Project Manager, or Accounting can connect Xero.', false)); return; }
  const legacy = req.query.legacy === '1';
  const nonce = crypto.randomBytes(12).toString('hex');
  await xeroStatusRef(companyId).set({ pendingNonce: nonce, pendingAt: Date.now() }, { merge: true });
  const state = Buffer.from(JSON.stringify({ companyId, uid: decoded.uid, nonce, legacy })).toString('base64url');
  res.redirect(XERO_AUTH_URL + '?' + new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: legacy ? XERO_SCOPES_LEGACY : XERO_SCOPES,
    state,
  }).toString());
});

exports.xeroOAuthCallback = functions.runWith({ secrets: XERO_SECRETS }).https.onRequest(async (req, res) => {
  const cfg = getXeroConfig();
  if (!cfg) { res.status(500).send('Xero is not configured.'); return; }
  const { code, state, error, error_description } = req.query;
  if (error) {
    // Older Xero apps reject the granular scopes -- retry once with the old ones.
    let st = {};
    try { st = JSON.parse(Buffer.from(String(state || ''), 'base64url').toString('utf8')); } catch (e) {}
    if (String(error) === 'invalid_scope' && !st.legacy) {
      res.send(xeroPage('One more step', 'Xero asked for the older permission names. Close this tab and click Connect Xero again — it will use them automatically.', false));
      await xeroStatusRef(st.companyId || '_').set({ useLegacyScopes: true }, { merge: true }).catch(() => {});
      return;
    }
    res.status(400).send(xeroPage('Xero did not connect', esc0(String(error_description || error)), false));
    return;
  }
  if (!code || !state) { res.status(400).send('Missing code/state from Xero.'); return; }
  let parsed;
  try { parsed = JSON.parse(Buffer.from(String(state), 'base64url').toString('utf8')); }
  catch (e) { res.status(400).send('Invalid state.'); return; }
  const { companyId, uid, nonce } = parsed;
  try {
    const st = await xeroStatusRef(companyId).get();
    if (!st.exists || st.data().pendingNonce !== nonce) { res.status(400).send(xeroPage('Link expired', 'Start again from Settings → Xero.', false)); return; }
    const tokenResp = await fetch(XERO_TOKEN_URL, {
      method: 'POST',
      headers: { 'Authorization': xeroBasicAuth(cfg), 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: String(code), redirect_uri: cfg.redirectUri }).toString(),
    });
    const tokens = await tokenResp.json();
    if (!tokenResp.ok || !tokens.refresh_token) {
      console.error('xeroOAuthCallback token exchange failed:', tokens);
      res.status(500).send(xeroPage('Xero did not return a connection', 'Close this tab and try again.', false));
      return;
    }
    const connResp = await fetch(XERO_CONNECTIONS_URL, { headers: { 'Authorization': 'Bearer ' + tokens.access_token, 'Accept': 'application/json' } });
    const conns = await connResp.json();
    const orgs = (Array.isArray(conns) ? conns : []).filter(c => c.tenantType === 'ORGANISATION');
    if (!orgs.length) { res.status(400).send(xeroPage('No Xero organisation', 'Pick your organisation on the Xero screen when connecting.', false)); return; }
    // Most recently authorised organisation wins (the one just picked).
    orgs.sort((a, b) => String(b.updatedDateUtc || '').localeCompare(String(a.updatedDateUtc || '')));
    const org = orgs[0];
    await xeroRef(companyId).set({
      accessToken: tokens.access_token,
      refreshTokenEncrypted: encryptSecret(tokens.refresh_token),
      expiresAt: Date.now() + (tokens.expires_in * 1000),
      tenantId: org.tenantId,
      tenantName: org.tenantName || '',
      connectedByUid: uid,
      connectedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await xeroStatusRef(companyId).set({
      connected: true,
      tenantName: org.tenantName || '',
      connectedAt: admin.firestore.FieldValue.serverTimestamp(),
      pendingNonce: admin.firestore.FieldValue.delete(),
      lastError: admin.firestore.FieldValue.delete(),
    }, { merge: true });
    res.send(xeroPage('Xero connected', 'Connected to <b>' + esc0(org.tenantName || 'your organisation') + '</b>. Back in JOBSMETRIX, click <b>Set up accounts</b> once.', true));
  } catch (e) {
    console.error('xeroOAuthCallback error:', e.message);
    res.status(500).send(xeroPage('Error connecting Xero', esc0(e.message), false));
  }
});
function esc0(s) { return String(s || '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }

function xeroCallableGuard(data, context, needFull) {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const companyId = data && data.companyId;
  if (!companyId || context.auth.token.companyId !== companyId) throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  if (needFull && !isQboFullAccess(context.auth.token)) throw new functions.https.HttpsError('permission-denied', 'Only Owner, Project Manager, or Accounting can do this.');
  return companyId;
}

exports.xeroDisconnect = functions.runWith({ secrets: XERO_SECRETS }).https.onCall(async (data, context) => {
  const companyId = xeroCallableGuard(data, context, true);
  const cfg = getXeroConfig();
  const doc = await xeroRef(companyId).get();
  if (cfg && doc.exists && doc.data().refreshTokenEncrypted) {
    try {
      await fetch(XERO_REVOKE_URL, {
        method: 'POST',
        headers: { 'Authorization': xeroBasicAuth(cfg), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: decryptSecret(doc.data().refreshTokenEncrypted) }).toString(),
      });
    } catch (e) { console.warn('Xero revoke failed (continuing):', e.message); }
  }
  await xeroRef(companyId).delete();
  await xeroStatusRef(companyId).set({ connected: false }, { merge: true });
  return { disconnected: true };
});

// Access tokens last 30 minutes; refresh tokens rotate on every use, so the
// new one is always saved (a transaction keeps two refreshes from racing).
async function ensureXeroAccessToken(companyId) {
  const cfg = getXeroConfig();
  if (!cfg) throw new Error('Xero is not configured (XERO_CLIENT_ID / XERO_CLIENT_SECRET missing).');
  const ref = xeroRef(companyId);
  const doc = await ref.get();
  if (!doc.exists) throw new Error('Xero is not connected yet — connect it in Settings first.');
  const d = doc.data();
  if (d.expiresAt && d.expiresAt - Date.now() > 2 * 60 * 1000) return { accessToken: d.accessToken, tenantId: d.tenantId };
  const resp = await fetch(XERO_TOKEN_URL, {
    method: 'POST',
    headers: { 'Authorization': xeroBasicAuth(cfg), 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: decryptSecret(d.refreshTokenEncrypted) }).toString(),
  });
  const tokens = await resp.json().catch(() => ({}));
  if (!resp.ok || !tokens.access_token) {
    // Another call may have just refreshed it -- re-read once before failing.
    const again = (await ref.get()).data() || {};
    if (again.expiresAt && again.expiresAt - Date.now() > 2 * 60 * 1000) return { accessToken: again.accessToken, tenantId: again.tenantId };
    console.error('Xero token refresh failed:', tokens);
    await xeroStatusRef(companyId).set({ lastError: 'Connection expired — reconnect Xero in Settings.' }, { merge: true }).catch(() => {});
    throw new Error('The Xero connection has expired or was removed — reconnect it in Settings.');
  }
  await ref.update({
    accessToken: tokens.access_token,
    refreshTokenEncrypted: tokens.refresh_token ? encryptSecret(tokens.refresh_token) : d.refreshTokenEncrypted,
    expiresAt: Date.now() + (tokens.expires_in * 1000),
  });
  return { accessToken: tokens.access_token, tenantId: d.tenantId };
}

async function xeroFetch(companyId, method, path, body) {
  const { accessToken, tenantId } = await ensureXeroAccessToken(companyId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const resp = await fetch(XERO_API + '/' + path, {
      method,
      headers: { 'Authorization': 'Bearer ' + accessToken, 'xero-tenant-id': tenantId, 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (resp.status === 429 && attempt < 2) {
      const wait = Math.min(10, Number(resp.headers.get('retry-after')) || 2);
      await new Promise(r => setTimeout(r, wait * 1000));
      continue;
    }
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const ve = (json.Elements || []).flatMap(e => (e.ValidationErrors || []).map(v => v.Message));
      const msg = ve.length ? ve.join('; ') : (json.Message || json.Detail || json.title || resp.statusText);
      console.error('Xero API error', { companyId, path, status: resp.status, msg });
      throw new Error('Xero: ' + msg);
    }
    return json;
  }
}
function xeroWhereStr(s) { return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function xeroDate(d) { return (d && /^\d{4}-\d{2}-\d{2}/.test(d)) ? String(d).slice(0, 10) : new Date().toISOString().slice(0, 10); }

async function xeroGetSettings(companyId) {
  const s = await xeroStatusRef(companyId).get();
  return s.exists ? s.data() : {};
}

// One-click setup: accounts, Stripe bank account, Job tracking category.
async function xeroRunSetup(companyId) {
  const existing = (await xeroFetch(companyId, 'GET', 'Accounts')).Accounts || [];
  const usedCodes = new Set(existing.map(a => String(a.Code || '')).filter(Boolean));
  const accounts = {};
  const created = [];
  for (const spec of XERO_ACCOUNTS) {
    let a = existing.find(x => String(x.Name || '').trim().toLowerCase() === spec.name.toLowerCase() && x.Status !== 'ARCHIVED');
    if (!a) {
      let code = Number(spec.code);
      while (usedCodes.has(String(code))) code++;
      const r = await xeroFetch(companyId, 'PUT', 'Accounts', { Code: String(code), Name: spec.name, Type: spec.type });
      a = (r.Accounts || [])[0];
      usedCodes.add(String(code));
      created.push(spec.name + ' (' + code + ')');
    }
    accounts[spec.key] = { id: a.AccountID, code: a.Code, name: a.Name };
  }
  // Card payments land in a "Stripe" bank account; Stripe's payouts to the
  // real bank are then a transfer, and its fees an expense -- the standard
  // way to keep card money matching to the cent.
  let stripeBank = existing.find(x => x.Type === 'BANK' && /stripe/i.test(x.Name || '') && x.Status !== 'ARCHIVED');
  if (!stripeBank) {
    try {
      const r = await xeroFetch(companyId, 'PUT', 'Accounts', { Name: 'Stripe', Type: 'BANK', BankAccountNumber: 'STRIPE', CurrencyCode: 'USD' });
      stripeBank = (r.Accounts || [])[0];
      created.push('Stripe (bank account)');
    } catch (e) {
      const r = await xeroFetch(companyId, 'PUT', 'Accounts', { Name: 'Stripe', Type: 'BANK', BankAccountNumber: 'STRIPE' });
      stripeBank = (r.Accounts || [])[0];
      created.push('Stripe (bank account)');
    }
  }
  accounts.stripeBank = { id: stripeBank.AccountID, code: stripeBank.Code || '', name: stripeBank.Name };
  const banks = existing.filter(x => x.Type === 'BANK' && x.Status !== 'ARCHIVED' && x.AccountID !== stripeBank.AccountID)
    .map(x => ({ id: x.AccountID, name: x.Name, code: x.Code || '' }));
  const cur = await xeroGetSettings(companyId);
  const depositBank = (cur.depositBank && banks.find(b => b.id === cur.depositBank.id)) || banks[0] || null;

  const tcs = (await xeroFetch(companyId, 'GET', 'TrackingCategories')).TrackingCategories || [];
  let tc = tcs.find(t => String(t.Name).toLowerCase() === 'job');
  if (!tc) {
    if (tcs.length >= 2) throw new Error('Xero allows 2 tracking categories and both are used — rename one to "Job" in Xero, then run Set up again.');
    const r = await xeroFetch(companyId, 'PUT', 'TrackingCategories', { Name: 'Job' });
    tc = (r.TrackingCategories || [])[0];
    created.push('Job tracking category');
  }
  await xeroStatusRef(companyId).set({
    setupDone: true, setupAt: Date.now(), accounts, banks, depositBank,
    tracking: { id: tc.TrackingCategoryID, name: tc.Name },
  }, { merge: true });
  return { created, accounts, banks, depositBank };
}

exports.xeroSetup = functions.runWith({ secrets: XERO_SECRETS, timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  const companyId = xeroCallableGuard(data, context, true);
  try {
    if (data.depositBankId) {
      const s = await xeroGetSettings(companyId);
      const b = (s.banks || []).find(x => x.id === data.depositBankId);
      if (!b) throw new Error('That bank account is not in Xero.');
      await xeroStatusRef(companyId).set({ depositBank: b }, { merge: true });
      return { depositBank: b };
    }
    return await xeroRunSetup(companyId);
  } catch (e) {
    console.error('xeroSetup failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

function xeroJobLabel(job, jobId) {
  const num = String(job.jobNumber || '').trim();
  const street = String(job.address || '').split(',')[0].trim();
  let label = num || street || String(job.name || jobId);
  if (num && street && !num.toLowerCase().includes(street.toLowerCase())) label = num + ' ' + street;
  return label.slice(0, 100);
}

// Makes sure the job has an active option under the "Job" tracking
// category; returns the tracking array for invoice/expense lines.
async function xeroJobTracking(companyId, settings, jobRef, job) {
  if (!settings.tracking || !settings.tracking.id) return [];
  if (job.xeroTrackingOption && job.xeroTrackingCategoryId === settings.tracking.id) {
    return [{ Name: settings.tracking.name, Option: job.xeroTrackingOption }];
  }
  const label = xeroJobLabel(job, jobRef.id);
  const r = await xeroFetch(companyId, 'GET', 'TrackingCategories/' + settings.tracking.id + '?includeArchived=true');
  const tc = (r.TrackingCategories || [])[0] || {};
  let opt = (tc.Options || []).find(o => String(o.Name).toLowerCase() === label.toLowerCase());
  if (!opt) {
    const c = await xeroFetch(companyId, 'PUT', 'TrackingCategories/' + settings.tracking.id + '/Options', { Name: label });
    opt = (c.Options || [])[0];
  } else if (opt.Status === 'ARCHIVED') {
    await xeroFetch(companyId, 'POST', 'TrackingCategories/' + settings.tracking.id + '/Options/' + opt.TrackingOptionID, { Name: opt.Name, Status: 'ACTIVE' }).catch(() => {});
  }
  await jobRef.update({ xeroTrackingOption: opt.Name, xeroTrackingCategoryId: settings.tracking.id }).catch(() => {});
  return [{ Name: settings.tracking.name, Option: opt.Name }];
}

async function xeroEnsureContact(companyId, jobRef, job) {
  if (job.xeroContactId) return job.xeroContactId;
  const name = String(job.client || job.name || 'Customer').trim();
  const email = String(job.email || job.clientEmail || '').trim();
  const found = await xeroFetch(companyId, 'GET', 'Contacts?where=' + encodeURIComponent(`Name=="${xeroWhereStr(name)}"`));
  let c = (found.Contacts || []).find(x => x.ContactStatus !== 'ARCHIVED');
  if (!c) {
    const body = { Name: name };
    if (email) body.EmailAddress = email;
    if (job.phone) body.Phones = [{ PhoneType: 'MOBILE', PhoneNumber: String(job.phone) }];
    if (job.address) body.Addresses = [{ AddressType: 'STREET', AddressLine1: String(job.address).slice(0, 500) }];
    const r = await xeroFetch(companyId, 'PUT', 'Contacts', body);
    c = (r.Contacts || [])[0];
  }
  await jobRef.update({ xeroContactId: c.ContactID }).catch(() => {});
  return c.ContactID;
}

// Splits each invoice line into labor and materials by the job's labor
// share (saved on the job by the app from the same margin formula the
// header bar uses). Lines always add up to the invoice total exactly.
function xeroInvoiceLines(inv, job, settings, tracking) {
  const acc = settings.accounts || {};
  // Default: the customer sees the invoice exactly as written in JOBSMETRIX,
  // one Xero line per invoice line, all to Job Income. The labor/materials
  // split stays in JOBSMETRIX (Job Margin Sheet). Splitting in Xero is an
  // opt-in setting (settings/xero.splitLines).
  if (!settings.splitLines) {
    const total0 = round2(inv.total);
    let src0 = Array.isArray(inv.lineItems) ? inv.lineItems.filter(l => l && (Number(l.qty) || 0) * (Number(l.rate) || 0) !== 0) : [];
    const sum0 = round2(src0.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.rate) || 0), 0));
    if (!src0.length || Math.abs(sum0 - total0) > 0.01) src0 = [{ desc: inv.type ? (inv.type + ' — ' + (job.address || job.name || '')) : (job.address || job.name || 'Invoice'), qty: 1, rate: total0 }];
    const code = (acc.jobIncome || acc.laborIncome || {}).code;
    return src0.map(l => ({ Description: String(l.desc || l.description || 'Work').slice(0, 3900), Quantity: Number(l.qty) || 1, UnitAmount: round2(Number(l.rate) || 0), AccountCode: code, Tracking: tracking }));
  }
  const share = Math.max(0, Math.min(1, Number(job.xeroLaborShare)));
  const hasShare = isFinite(Number(job.xeroLaborShare)) && job.xeroLaborShare !== null && job.xeroLaborShare !== undefined && job.xeroLaborShare !== '';
  const total = round2(inv.total);
  let src = Array.isArray(inv.lineItems) ? inv.lineItems.filter(l => l && (Number(l.qty) || 0) * (Number(l.rate) || 0) !== 0) : [];
  const srcSum = round2(src.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.rate) || 0), 0));
  if (!src.length || Math.abs(srcSum - total) > 0.01) src = [{ desc: inv.type ? (inv.type + ' — ' + (job.address || job.name || '')) : (job.address || job.name || 'Invoice'), qty: 1, rate: total }];
  const lines = [];
  src.forEach(l => {
    const amt = round2((Number(l.qty) || 0) * (Number(l.rate) || 0));
    const desc = String(l.desc || l.description || 'Work').slice(0, 3900);
    // Lines that say what they are (change order lines carry costType) go
    // straight to the matching income account -- no split needed.
    if (l.costType) {
      const isLabor = /labor|labour|sub/i.test(String(l.costType));
      const a = isLabor ? acc.laborIncome : acc.materialsIncome;
      lines.push({ Description: desc, Quantity: 1, UnitAmount: amt, AccountCode: a && a.code, Tracking: tracking });
      return;
    }
    if (!hasShare) {
      lines.push({ Description: desc, Quantity: 1, UnitAmount: amt, AccountCode: acc.laborIncome && acc.laborIncome.code, Tracking: tracking });
      return;
    }
    const labor = round2(amt * share);
    const mat = round2(amt - labor);
    if (labor) lines.push({ Description: desc + ' — labor', Quantity: 1, UnitAmount: labor, AccountCode: acc.laborIncome && acc.laborIncome.code, Tracking: tracking });
    if (mat) lines.push({ Description: desc + ' — materials', Quantity: 1, UnitAmount: mat, AccountCode: acc.materialsIncome && acc.materialsIncome.code, Tracking: tracking });
  });
  return lines;
}

// Creates or updates the Xero invoice for one JOBSMETRIX invoice, then
// applies any payment JOBSMETRIX has recorded that Xero doesn't have yet,
// plus the Stripe fee for it. Safe to call again and again.
async function syncInvoiceToXero(companyId, jobId, invoiceId) {
  const settings = await xeroGetSettings(companyId);
  if (!settings.connected) throw new Error('Xero is not connected.');
  if (!settings.setupDone) throw new Error('Run Set up accounts in Settings → Xero first.');
  const db = admin.firestore();
  const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
  const invRef = jobRef.collection('invoices').doc(invoiceId);
  const [jobDoc, invDoc] = await Promise.all([jobRef.get(), invRef.get()]);
  if (!jobDoc.exists || !invDoc.exists) throw new Error('Job or invoice not found.');
  const job = jobDoc.data();
  let inv = invDoc.data();
  if (inv.status === 'Void') return { skipped: 'void' };
  if (!(Number(inv.total) > 0)) throw new Error('Invoice total is $0.');

  // Job Income account (added after first setup) -- make it on first use.
  if (!settings.splitLines && !(settings.accounts && settings.accounts.jobIncome)) {
    const existing = (await xeroFetch(companyId, 'GET', 'Accounts')).Accounts || [];
    let a = existing.find(x => String(x.Name || '').trim().toLowerCase() === 'job income' && x.Status !== 'ARCHIVED');
    if (!a) {
      const used = new Set(existing.map(x => String(x.Code || '')));
      let code = 4000; while (used.has(String(code))) code++;
      a = ((await xeroFetch(companyId, 'PUT', 'Accounts', { Code: String(code), Name: 'Job Income', Type: 'REVENUE' })).Accounts || [])[0];
    }
    settings.accounts = { ...(settings.accounts || {}), jobIncome: { id: a.AccountID, code: a.Code, name: a.Name } };
    await xeroStatusRef(companyId).set({ accounts: settings.accounts }, { merge: true });
  }
  const contactId = await xeroEnsureContact(companyId, jobRef, job);
  const tracking = await xeroJobTracking(companyId, settings, jobRef, job);
  const lines = xeroInvoiceLines(inv, job, settings, tracking);
  const base = {
    Type: 'ACCREC',
    Contact: { ContactID: contactId },
    Date: xeroDate(inv.date),
    DueDate: xeroDate(inv.dueDate || inv.date),
    LineAmountTypes: 'NoTax',
    Reference: String(job.jobNumber || job.address || '').slice(0, 255),
    LineItems: lines,
    Status: 'AUTHORISED',
  };
  if (inv.number) base.InvoiceNumber = String(inv.number).slice(0, 255);

  let x = null;
  if (inv.xeroInvoiceId) {
    const cur = ((await xeroFetch(companyId, 'GET', 'Invoices/' + inv.xeroInvoiceId)).Invoices || [])[0];
    if (cur && (cur.Status === 'VOIDED' || cur.Status === 'DELETED')) {
      x = null; // voided in Xero -- make a fresh one below
    } else if (cur && !(Number(cur.AmountPaid) > 0) && !(Number(cur.AmountCredited) > 0) && Math.abs(round2(cur.Total) - round2(inv.total)) > 0.009) {
      x = ((await xeroFetch(companyId, 'POST', 'Invoices/' + inv.xeroInvoiceId, { InvoiceID: inv.xeroInvoiceId, ...base })).Invoices || [])[0];
    } else {
      x = cur;
    }
  }
  if (!x) {
    // Same number already in Xero (made by hand)? Link to it instead of a duplicate.
    if (inv.number) {
      const f = await xeroFetch(companyId, 'GET', 'Invoices?InvoiceNumbers=' + encodeURIComponent(String(inv.number)));
      x = (f.Invoices || []).find(i => i.Type === 'ACCREC' && i.Status !== 'VOIDED' && i.Status !== 'DELETED') || null;
    }
    if (!x) x = ((await xeroFetch(companyId, 'PUT', 'Invoices', base)).Invoices || [])[0];
  }
  if (!x || !x.InvoiceID) throw new Error('Xero did not return an invoice.');

  let onlineUrl = inv.xeroOnlineUrl || '';
  if (!onlineUrl) {
    try {
      const o = await xeroFetch(companyId, 'GET', 'Invoices/' + x.InvoiceID + '/OnlineInvoice');
      onlineUrl = ((o.OnlineInvoices || [])[0] || {}).OnlineInvoiceUrl || '';
    } catch (e) { console.warn('Xero online invoice link:', e.message); }
  }
  const upd = { xeroInvoiceId: x.InvoiceID, xeroInvoiceNumber: x.InvoiceNumber || '', xeroSyncedAt: Date.now() };
  if (onlineUrl) upd.xeroOnlineUrl = onlineUrl;
  await invRef.update(upd);

  // Payments JOBSMETRIX knows about that Xero doesn't.
  inv = (await invRef.get()).data();
  const amtPaid = round2(inv.amtPaid);
  const synced = round2(inv.xeroLastSyncedAmtPaid);
  let paymentPushed = 0;
  if (amtPaid > synced + 0.009) {
    const fresh = ((await xeroFetch(companyId, 'GET', 'Invoices/' + x.InvoiceID)).Invoices || [])[0] || x;
    const due = round2(fresh.AmountDue);
    const xPaid = round2(fresh.AmountPaid);
    // Xero already shows at least this much paid (paid on Xero's page) -- just catch up the marker.
    const delta = Math.min(round2(amtPaid - Math.max(synced, xPaid)), due);
    if (delta > 0.009) {
      const isCard = /stripe|card/i.test(String(inv.paymentMethod || inv.payMethod || ''));
      const acct = isCard ? (settings.accounts && settings.accounts.stripeBank) : settings.depositBank;
      if (!acct || !acct.id) throw new Error('Pick the bank account checks and cash go to (Settings → Xero).');
      await xeroFetch(companyId, 'PUT', 'Payments', {
        Invoice: { InvoiceID: x.InvoiceID },
        Account: { AccountID: acct.id },
        Date: xeroDate(inv.paidDate),
        Amount: delta,
        Reference: ('JOBSMETRIX ' + (inv.paymentMethod || inv.payMethod || '')).trim().slice(0, 255),
      });
      paymentPushed = delta;
    }
    await invRef.update({ xeroLastSyncedAmtPaid: Math.max(amtPaid, synced) });
  }

  // Stripe fees taken on this invoice -> Card Processing Fees, out of the Stripe bank account.
  const fee = round2(inv.stripeFeeTotal);
  const feeSynced = round2(inv.xeroLastSyncedFee);
  if (fee > feeSynced + 0.009 && settings.accounts && settings.accounts.stripeBank && settings.accounts.cardFees) {
    const feeDelta = round2(fee - feeSynced);
    await xeroFetch(companyId, 'PUT', 'BankTransactions', {
      Type: 'SPEND',
      Contact: { Name: 'Stripe' },
      BankAccount: { AccountID: settings.accounts.stripeBank.id },
      Date: xeroDate(inv.paidDate),
      Reference: ('Card fee ' + (inv.number || '')).trim(),
      LineAmountTypes: 'NoTax',
      LineItems: [{ Description: 'Stripe fee — ' + (inv.number || '') + ' ' + (job.address || ''), Quantity: 1, UnitAmount: feeDelta, AccountCode: settings.accounts.cardFees.code, Tracking: tracking }],
    });
    await invRef.update({ xeroLastSyncedFee: fee });
  }
  return { success: true, xeroInvoiceId: x.InvoiceID, number: x.InvoiceNumber || '', onlineUrl, paymentPushed };
}

exports.xeroPushInvoice = functions.runWith({ secrets: XERO_SECRETS, timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  const companyId = xeroCallableGuard(data, context, true);
  const { jobId, invoiceId, laborShare } = data || {};
  if (!jobId || !invoiceId) throw new functions.https.HttpsError('invalid-argument', 'Missing jobId/invoiceId.');
  try {
    if (laborShare !== undefined && laborShare !== null && isFinite(Number(laborShare)) && Number(laborShare) >= 0 && Number(laborShare) <= 1) {
      await admin.firestore().collection('companies').doc(companyId).collection('jobs').doc(jobId)
        .update({ xeroLaborShare: Math.round(Number(laborShare) * 10000) / 10000 });
    }
    return await syncInvoiceToXero(companyId, jobId, invoiceId);
  } catch (e) {
    console.error('xeroPushInvoice failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

// Payments made on Xero's own pay page (or entered in Xero by hand) come
// back into JOBSMETRIX.
async function pullXeroPayments(companyId) {
  const db = admin.firestore();
  const jobsSnap = await db.collection('companies').doc(companyId).collection('jobs').get();
  const targets = [];
  await Promise.all(jobsSnap.docs.map(async jd => {
    const job = jd.data();
    if (job.status === 'Closed Lost') return;
    const invSnap = await jd.ref.collection('invoices').where('xeroInvoiceId', '>', '').get().catch(() => null);
    if (!invSnap) return;
    invSnap.forEach(d => {
      const inv = d.data();
      if (!inv.xeroInvoiceId || inv.status === 'Paid' || inv.status === 'Void') return;
      if (round2(inv.total) - round2(inv.amtPaid) <= 0.009) return;
      targets.push({ jobRef: jd.ref, jobId: jd.id, job, invRef: d.ref, invId: d.id, inv });
    });
  }));
  const updated = [];
  for (let i = 0; i < targets.length; i += 40) {
    const chunk = targets.slice(i, i + 40);
    const r = await xeroFetch(companyId, 'GET', 'Invoices?IDs=' + chunk.map(t => t.inv.xeroInvoiceId).join(','));
    const byId = {};
    (r.Invoices || []).forEach(x => { byId[x.InvoiceID] = x; });
    for (const t of chunk) {
      const x = byId[t.inv.xeroInvoiceId];
      if (!x) continue;
      const paidInXero = round2(x.AmountPaid) + round2(x.AmountCredited);
      const had = round2(t.inv.amtPaid);
      if (paidInXero <= had + 0.009) continue;
      const total = round2(t.inv.total);
      const newPaid = Math.min(total || paidInXero, paidInXero);
      const amountNow = round2(newPaid - had);
      const full = newPaid >= total - 0.009;
      const today = new Date().toISOString().split('T')[0];
      const lastPay = (x.Payments || []).map(p => String(p.Date || '')).sort().pop() || '';
      const m = /\/Date\((\d+)/.exec(lastPay);
      const paidDate = m ? new Date(Number(m[1])).toISOString().split('T')[0] : today;
      const upd = {
        amtPaid: newPaid,
        xeroLastSyncedAmtPaid: Math.max(round2(t.inv.xeroLastSyncedAmtPaid), newPaid),
        status: full ? 'Paid' : 'Partial',
        paymentMethod: 'Xero',
        xeroPaymentPulledAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (full) upd.paidDate = paidDate;
      await t.invRef.update(upd);
      const amtStr = amountNow.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      await t.jobRef.collection('logs').add({
        date: today,
        notes: `Invoice ${t.inv.number || ''} ${full ? 'paid' : 'partly paid'} (Xero) — $${amtStr}`.replace('  ', ' '),
        type: 'invoice_paid', userName: 'Xero (auto)', companyId,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
      if (QBO_PULL_EARLY_STATUSES.includes(t.job.status)) {
        await t.jobRef.update({ status: 'To Be Scheduled', statusDate: today, updatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: 'Xero (auto)' }).catch(() => {});
        await t.jobRef.collection('logs').add({
          date: today, notes: 'Deposit received — moved to To Be Scheduled', type: 'status_change',
          userName: 'Xero (auto)', companyId, createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {});
        t.job.status = 'To Be Scheduled';
      }
      updated.push({ jobId: t.jobId, invoiceId: t.invId, number: t.inv.number || '', jobName: t.job.address || t.job.name || '', amount: amountNow, full });
    }
  }
  await xeroStatusRef(companyId).set({ lastPaymentPullAt: Date.now(), lastPaymentPullChecked: targets.length }, { merge: true }).catch(() => {});
  return { checked: targets.length, updated };
}

exports.xeroSyncPayments = functions.runWith({ secrets: XERO_SECRETS, timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  const companyId = xeroCallableGuard(data, context, false);
  const s = await xeroGetSettings(companyId);
  if (!s.connected) return { checked: 0, updated: [], notConnected: true };
  try { return await pullXeroPayments(companyId); }
  catch (e) { console.error('xeroSyncPayments failed:', e.message); throw new functions.https.HttpsError('internal', e.message); }
});

exports.xeroPaymentPullScheduled = functions.runWith({ secrets: XERO_SECRETS, timeoutSeconds: 300 }).pubsub
  .schedule('every 30 minutes').onRun(async () => {
    const companies = await admin.firestore().collection('companies').get();
    for (const c of companies.docs) {
      try {
        const s = await xeroGetSettings(c.id);
        if (!s.connected) continue;
        const r = await pullXeroPayments(c.id);
        if (r.updated.length) console.log('Xero payments pulled', c.id, r.updated.length);
      } catch (e) { console.error('Xero scheduled pull failed for', c.id, e.message); }
    }
    return null;
  });

// XERO_V1: a change order the customer approves (in the app, from the
// Change Orders page, or by signing in the portal) gets its own invoice right
// away -- same lines, its own number -- and that invoice goes to Xero.
// Credits (negative change orders) are left for the owner to handle.
const CO_APPROVED = ['Customer Approved', 'Approved'];
// AUTO_CO_INVOICE_EMAIL_V1 (Travis 12/1/26): when an approved change order
// becomes an invoice, email that invoice to the customer right away -- same
// email the Invoices tab sends (Xero pay page or Stripe Pay Now, portal link,
// check instructions). Company setting coAutoEmailInvoice (default on).
// Never throws: a failure is written to the job log so the office can send
// it by hand from the Invoices tab.
async function autoEmailInvoice(companyId, jobId, invoiceId, xeroOnlineUrl, opts) {
  opts = opts || {}; // PROPOSAL_AUTO_INVOICE_V1: { who, intro, reason }
  const db = admin.firestore();
  const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
  const invRef = jobRef.collection('invoices').doc(invoiceId);
  const log = (type, notes) => jobRef.collection('logs').add({
    date: new Date().toISOString().split('T')[0], type, userName: opts.who || 'Change order (auto)', companyId, notes,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }).catch(() => {});
  try {
    const [jobDoc, invDoc, compDoc, xeroDoc] = await Promise.all([
      jobRef.get(), invRef.get(),
      db.collection('companies').doc(companyId).collection('settings').doc('company').get(),
      db.collection('companies').doc(companyId).collection('settings').doc('xero').get(),
    ]);
    const job = jobDoc.data() || {}, inv = invDoc.data() || {};
    const comp = compDoc.exists ? compDoc.data() : {};
    const xs = xeroDoc.exists ? xeroDoc.data() : {};
    if (!opts.who && comp.coAutoEmailInvoice === false) return;
    const invNum = inv.number || 'Invoice';
    const to = job.email || job.clientEmail || '';
    if (!to) { await log('invoice_email_failed', `Invoice ${invNum} was NOT emailed automatically: this job has no customer email. Add one and email it from the Invoices tab.`); return; }
    const balance = Math.round(((inv.total || 0) - (inv.amtPaid || 0)) * 100) / 100;
    const payOnline = comp.invoicePayOnline !== false;
    let payLink = '';
    if (payOnline && balance > 0) {
      const xeroUrl = (xeroOnlineUrl && !xeroOnlineUrl.startsWith('QBO:') ? xeroOnlineUrl : '') || inv.xeroOnlineUrl || '';
      const qbLink = (xeroOnlineUrl && xeroOnlineUrl.startsWith('QBO:') ? xeroOnlineUrl.slice(4) : '') || inv.qbPaymentLink || '';
      if (xs.connected && xs.setupDone && xs.usePayPage && xeroUrl) payLink = xeroUrl;
      else if (qbLink && !(await stripeConnectedFor(companyId)) && (await qboConnected(companyId))) payLink = qbLink; // QBO_PAYLINK_V1 + STRIPE_BACK_V1: Stripe wins once connected
      else {
        try {
          const stripe = await getStripeClientForCompany(companyId);
          const session = await stripe.checkout.sessions.create({
            mode: 'payment', payment_method_types: ['card', 'us_bank_account'],
            line_items: [{ price_data: { currency: 'usd', unit_amount: Math.round(balance * 100),
              product_data: { name: (job.name || 'Invoice') + ' - Invoice', description: 'Invoice #' + invoiceId.slice(-6).toUpperCase() } }, quantity: 1 }],
            metadata: { companyId, jobId, invoiceId },
            payment_intent_data: { metadata: { companyId, jobId, invoiceId } },
            success_url: 'https://jobsmetrix.com/?paid=1&invoice=' + invoiceId,
            cancel_url: 'https://jobsmetrix.com/?paid=0&invoice=' + invoiceId,
          });
          payLink = session.url;
          await invRef.update({ paymentLink: session.url, stripeCheckoutSessionId: session.id, stripeCheckoutSessionCreatedAt: admin.firestore.FieldValue.serverTimestamp() });
        } catch (e) {
          await log('invoice_email_failed', `Invoice ${invNum} was NOT emailed automatically: no payment link could be made (${e.message}). Email it from the Invoices tab.`);
          return;
        }
      }
    }
    if (payLink) { // INVOICE_OPEN_TRACK_V1
      const tok = require('crypto').randomBytes(16).toString('hex');
      await invRef.update({ payToken: tok, payTarget: payLink });
      payLink = 'https://us-central1-kytrac-72d91.cloudfunctions.net/invoiceOpen?t=' + encodeURIComponent([companyId, jobId, invoiceId, tok].join('~'));
    }
    let portalUrl = '';
    try {
      const ps = await db.collection('portalTokens').where('jobId', '==', jobId).limit(1).get();
      if (!ps.empty) portalUrl = 'https://jobsmetrix.com/?portal=' + ps.docs[0].id;
    } catch (e) {}
    const name = job.client || 'Customer';
    const total = (inv.total || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const due = inv.dueDate || '';
    const payableTo = String(comp.checkPayableTo || comp.companyName || '').trim();
    const addr = String(comp.address || '').trim();
    const remitHtml = !payableTo ? '' : '<div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:14px;margin:16px 0;font-size:.85rem;color:#374151">'
      + '<div style="font-weight:700;color:#111827;margin-bottom:6px">Prefer to pay by check?</div>'
      + 'Make checks payable to <strong>' + esc0(payableTo) + '</strong>' + (addr ? '<br>Mail to: ' + esc0(addr) : '')
      + '<div style="font-size:.78rem;color:#6b7280;margin-top:6px">Please include the invoice number on your check.</div></div>';
    const remitText = !payableTo ? '' : '\n\nPrefer to pay by check? Make checks payable to ' + payableTo + (addr ? '\nMail to: ' + addr : '') + '\nPlease include the invoice number on your check.';
    const subject = `Invoice ${invNum} — $${total} — ${job.name || 'Your Project'}`;
    const bodyHtml = `
    <h2 style="color:#d97706;margin-top:0">Invoice ${esc0(invNum)}</h2>
    <p>Hi ${esc0(name)},</p>
    <p>${esc0(opts.intro || 'Thank you for approving the change order. Your invoice for it is below.')}</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#666;width:140px">Project</td><td style="padding:8px;font-weight:600">${esc0(job.name || '')}</td></tr>
      <tr style="background:#f9f9f9"><td style="padding:8px;color:#666">Invoice #</td><td style="padding:8px;font-weight:600">${esc0(invNum)}</td></tr>
      <tr><td style="padding:8px;color:#666">Amount Due</td><td style="padding:8px;font-weight:700;font-size:1.1rem;color:#d97706">$${total}</td></tr>
      ${due ? `<tr style="background:#f9f9f9"><td style="padding:8px;color:#666">Due Date</td><td style="padding:8px">${esc0(due)}</td></tr>` : ''}
    </table>
    ${payLink ? `<div style="text-align:center;margin:24px 0"><a href="${payLink}" style="background:#d97706;color:#fff;padding:14px 32px;border-radius:10px;text-decoration:none;font-weight:700;font-size:1rem;display:inline-block">💳 Pay Now</a></div>` : ''}
    ${portalUrl ? `<p style="font-size:.85rem;color:#666;text-align:center"><a href="${portalUrl}" style="color:#d97706">View your project portal →</a></p>` : ''}
    ${remitHtml}
    ${inv.notes ? `<p style="font-size:.85rem;color:#444;border-top:1px solid #eee;padding-top:12px;margin-top:16px">${esc0(inv.notes)}</p>` : ''}`;
    const bodyText = `Hi ${name},\n\nInvoice ${invNum} for $${total} is ready.\n${due ? 'Due: ' + due + '\n' : ''}${payLink ? '\nPay online: ' + payLink : ''}\n${portalUrl ? '\nView portal: ' + portalUrl : ''}${remitText}`;
    await sendBrandedEmail(companyId, { to, cc: job.email2, toName: name, subject, bodyHtml, bodyText, docType: 'invoice', jobId, sentBy: opts.who || 'Change order (auto)' });
    await invRef.update({ status: 'Sent', emailedAt: admin.firestore.FieldValue.serverTimestamp(), autoEmailed: true });
    await log('invoice_emailed', `Invoice ${invNum} ($${total}) emailed to ${to}${secondEmail(job.email2, to) ? ' and ' + secondEmail(job.email2, to) : ''} automatically after ${opts.reason || 'change order approval'}.`);
  } catch (e) {
    console.error('autoEmailInvoice failed:', e.message);
    await log('invoice_email_failed', `Invoice ${invNum0(invoiceId)} was NOT emailed automatically: ${e.message}. Email it from the Invoices tab.`);
  }
}
function invNum0(id) { return '#' + String(id || '').slice(-6).toUpperCase(); }

// MONEY_LOCK_V2: crew can send in a change order but can't see the others, so the
// server gives it the next number.
exports.coNumberAssign = functions.firestore
  .document('companies/{companyId}/jobs/{jobId}/changeorders/{coId}')
  .onCreate(async (snap) => {
    if ((snap.data() || {}).coNumber) return null;
    const all = await snap.ref.parent.get(); let top = 0;
    all.forEach((d) => { const m = String(d.data().coNumber || '').match(/^CO-(\d+)$/); if (m) top = Math.max(top, Number(m[1])); });
    return snap.ref.update({ coNumber: 'CO-' + String(Math.max(top, all.size - 1) + 1).padStart(3, '0') });
  });

exports.changeOrderAutoInvoice = functions.runWith({ secrets: ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET', 'GMAIL_SERVICE_ACCOUNT_KEY', 'QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 180 }).firestore
  .document('companies/{companyId}/jobs/{jobId}/changeorders/{coId}')
  .onWrite(async (change, context) => {
    const { companyId, jobId, coId } = context.params;
    if (!change.after.exists) return null;
    const before = change.before.exists ? change.before.data() : {};
    const after = change.after.data();
    if (!CO_APPROVED.includes(after.status) || CO_APPROVED.includes(before.status)) return null;
    if (after.invoiceId || after.appliedToEstimate || after.autoInvoiceStartedAt) return null;
    const amount = round2(after.amount);
    if (!(amount > 0)) return null;
    const db = admin.firestore();
    const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
    const coRef = change.after.ref;
    // Claim it once, so a retry or a second write can't make two invoices.
    const claimed = await db.runTransaction(async tx => {
      const s = await tx.get(coRef);
      const d = s.data() || {};
      if (d.invoiceId || d.autoInvoiceStartedAt) return false;
      tx.update(coRef, { autoInvoiceStartedAt: Date.now() });
      return true;
    });
    if (!claimed) return null;
    const jobDoc = await jobRef.get();
    const job = jobDoc.exists ? jobDoc.data() : {};
    const invSnap = await jobRef.collection('invoices').get();
    const used = new Set(invSnap.docs.map(d => String(d.data().number || '')));
    const base = String(job.jobNumber || 'INV');
    let n = invSnap.docs.length + 1, number;
    do { number = base + '-' + String(n).padStart(3, '0'); n++; } while (used.has(number));
    const items = (Array.isArray(after.lineItems) && after.lineItems.length)
      ? after.lineItems.map(li => ({ desc: li.desc || after.title || 'Change order', qty: Number(li.qty) || 1, rate: Number(li.unitPrice) || 0, costType: li.costType || '' }))
      : [{ desc: 'Change Order: ' + (after.title || ''), qty: 1, rate: amount }];
    const sum = round2(items.reduce((s, l) => s + l.qty * l.rate, 0));
    const lineItems = Math.abs(sum - amount) <= 0.01 ? items : [{ desc: 'Change Order: ' + (after.title || ''), qty: 1, rate: amount }];
    const today = new Date().toISOString().split('T')[0];
    const due = new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];
    const invRef = await jobRef.collection('invoices').add({
      number, type: 'Change Order', date: today, dueDate: due, status: 'Draft',
      lineItems, subtotal: amount, taxRate: 0, taxAmt: 0, total: amount, amtPaid: 0,
      paidDate: '', payMethod: '', paymentLink: '',
      notes: 'Change Order: ' + (after.title || '') + (after.reason ? ' — ' + after.reason : ''),
      changeOrderId: coId, companyId, autoCreated: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: 'Change order approval (auto)',
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await coRef.update({ status: 'Invoiced', invoiceId: invRef.id, approvedStatus: after.status, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    const amtStr = amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    let xeroNote = '', xeroOnlineUrl = '';
    try {
      const s = await xeroGetSettings(companyId);
      if (s.connected && s.setupDone) { const r = await syncInvoiceToXero(companyId, jobId, invRef.id); xeroOnlineUrl = (r && r.onlineUrl) || ''; xeroNote = ' and sent to Xero' + (r && r.number ? ' (' + r.number + ')' : ''); }
      else if (await qboConnected(companyId)) { const q = await syncInvoiceToQbo(companyId, jobId, invRef.id); xeroNote = ' and sent to QuickBooks'; if (q && q.qbPaymentLink) xeroOnlineUrl = 'QBO:' + q.qbPaymentLink; } // QBO_JOBS_V1
    } catch (e) { xeroNote = ' — could not send to Xero: ' + e.message; console.error('CO auto-invoice Xero push failed:', e.message); }
    await jobRef.collection('logs').add({
      date: today, type: 'invoice_created', userName: 'Change order (auto)', companyId,
      notes: `Change order approved — invoice ${number} created for $${amtStr}${xeroNote}.`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    }).catch(() => {});
    await autoEmailInvoice(companyId, jobId, invRef.id, xeroOnlineUrl); // AUTO_CO_INVOICE_EMAIL_V1
    return null;
  });

// PROPOSAL_AUTO_INVOICE_V1 (Travis 12/16/26): when the customer signs the
// proposal, the first payment (deposit) invoice is made from the payment
// schedule and emailed with its pay link — no manual step. Once per proposal.
// JTXD by default; another company turns it on with settings/company.proposalAutoInvoice = true.
function proposalStages(ps) {
  ps = ps || {};
  const t = ps.type || 'none';
  if (t === 'full') return [{ pct: 100, label: 'Payment in Full' }];
  if (t === '50/50') return [{ pct: 50, label: 'Deposit' }, { pct: 50, label: 'Final Payment' }];
  if (t === '50/25/25') return [{ pct: 50, label: 'Deposit' }, { pct: 25, label: 'Progress Payment' }, { pct: 25, label: 'Final Payment' }];
  if (t === '10/40/25/25') return [{ pct: 10, label: 'Deposit' }, { pct: 40, label: 'Materials & Mobilization' }, { pct: 25, label: 'Progress Payment' }, { pct: 25, label: 'Final Payment' }];
  if (t === '35/25/25/15') return [{ pct: 35, label: 'Deposit' }, { pct: 25, label: 'Progress Payment' }, { pct: 25, label: 'Progress Payment 2' }, { pct: 15, label: 'Final Payment' }];
  if (t === 'custom' && Array.isArray(ps.customPcts) && ps.customPcts.length) return ps.customPcts.map((pct, i, a) => ({ pct: Number(pct) || 0, label: i === 0 ? (a.length === 1 ? 'Payment in Full' : 'Deposit') : (i === a.length - 1 ? 'Final Payment' : 'Payment ' + (i + 1)) }));
  return [];
}
exports.proposalAutoInvoice = functions.runWith({ secrets: ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET', 'GMAIL_SERVICE_ACCOUNT_KEY', 'QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 120 }).firestore
  .document('companies/{companyId}/jobs/{jobId}/proposals/{proposalId}')
  .onWrite(async (change, context) => {
    const { companyId, jobId, proposalId } = context.params;
    if (!change.after.exists) return null;
    const before = change.before.exists ? change.before.data() : {};
    const after = change.after.data();
    if (after.status !== 'approved' || before.status === 'approved') return null;
    try { await proposalSubCallTodos(companyId, jobId, change.after.ref); } catch (e) { console.error('sub call todos', e.message); }
    return proposalDepositInvoice(companyId, jobId, proposalId, change.after.ref, after, false);
  });
// SUBS_AS_VENDORS_V1 (Travis 12/16/26): when the customer signs, the office
// gets one to-do per subcontractor on the estimate — who to call, their phone,
// the scope lines and what we budgeted — so the sub gets booked.
async function proposalSubCallTodos(companyId, jobId, propRef) {
  const db = admin.firestore();
  const claimed = await db.runTransaction(async tx => {
    const s = await tx.get(propRef); const d = s.data() || {};
    if (d.subCallTodosAt) return false;
    tx.update(propRef, { subCallTodosAt: Date.now() }); return true;
  });
  if (!claimed) return;
  const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
  const job = (await jobRef.get()).data() || {};
  const items = [];
  const walk = async ref => {
    const [it, sg] = await Promise.all([ref.collection('items').get(), ref.collection('subgroups').get()]);
    it.forEach(d => items.push(d.data()));
    for (const d of sg.docs) await walk(d.ref);
  };
  for (const g of (await jobRef.collection('estimateGroups').get()).docs) await walk(g.ref);
  const subs = items.filter(i => i.costType === 'Subcontractor' && (Number(i.qty) || 0) !== 0);
  if (!subs.length) return;
  const byVendor = {};
  subs.forEach(i => { const k = i.subVendorId || ''; (byVendor[k] = byVendor[k] || []).push(i); });
  const street = String(job.address || '').split(',')[0];
  const jobLabel = (job.jobNumber || '') + (street ? ' · ' + street : '');
  const money = n => '$' + (Math.round(n * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const today = new Date().toISOString().split('T')[0];
  for (const [vid, lines] of Object.entries(byVendor)) {
    let v = {};
    if (vid) { const vs = await db.collection('companies').doc(companyId).collection('vendors').doc(vid).get(); v = vs.exists ? vs.data() : {}; }
    const name = v.name || lines[0].subVendorName || '';
    const cost = lines.reduce((t, i) => t + (Number(i.qty) || 1) * (Number(i.unitCost) || 0), 0);
    const scope = lines.map(i => i.desc).filter(Boolean).slice(0, 4).join('; ');
    const text = name
      ? `📞 Call ${name}${v.phone ? ' (' + v.phone + ')' : ''} to book them for ${jobLabel} — ${scope}. Budgeted ${money(cost)}.`
      : `📞 Pick and call a subcontractor for ${jobLabel} — ${scope}. Budgeted ${money(cost)}. (No sub was chosen on the estimate.)`;
    await db.collection('companies').doc(companyId).collection('todos').add({
      text, priority: 'high', dueDate: today, jobId, jobName: job.name || jobLabel, assignee: '', assigneeName: '',
      hat: 'office', done: false, companyId, createdAt: admin.firestore.FieldValue.serverTimestamp(),
      createdBy: 'customer-portal', source: 'sub_call', subVendorId: vid || '', subVendorPhone: v.phone || '',
    });
  }
  await jobRef.collection('logs').add({ date: today, type: 'todo_created', userName: 'Proposal signed (auto)', companyId, jobId,
    notes: `Customer signed — ${Object.keys(byVendor).length} call-the-sub to-do${Object.keys(byVendor).length === 1 ? '' : 's'} created for the office.`,
    createdAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
}
// Callable (Owner / Office Manager): run the same thing for a proposal signed
// before the automation existed, or one that failed.
exports.proposalDepositInvoiceNow = functions.runWith({ secrets: ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET', 'GMAIL_SERVICE_ACCOUNT_KEY', 'QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId, role = context.auth.token.role || '';
  if (!companyId || !['Owner', 'Office Manager'].includes(role)) throw new functions.https.HttpsError('permission-denied', 'Owner or Office Manager only.');
  const jobId = String((data && data.jobId) || '');
  if (!jobId) throw new functions.https.HttpsError('invalid-argument', 'jobId needed.');
  const ps = await admin.firestore().collection('companies').doc(companyId).collection('jobs').doc(jobId).collection('proposals').where('status', '==', 'approved').get();
  if (ps.empty) throw new functions.https.HttpsError('failed-precondition', 'No signed proposal on this job.');
  const d = ps.docs.sort((a, b) => ((b.data().respondedAt || {}).seconds || 0) - ((a.data().respondedAt || {}).seconds || 0))[0];
  await proposalDepositInvoice(companyId, jobId, d.id, d.ref, d.data(), true);
  const after = (await d.ref.get()).data() || {};
  return { invoiceId: after.depositInvoiceId || null };
});
async function proposalDepositInvoice(companyId, jobId, proposalId, propRef, after, manual) {
    if (after.depositInvoiceId || (after.autoInvoiceStartedAt && !manual)) return null;
    const db = admin.firestore();
    const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
    const today = new Date().toISOString().split('T')[0];
    const log = (type, notes) => jobRef.collection('logs').add({ date: today, type, userName: 'Proposal signed (auto)', companyId, jobId, notes, createdAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    const compDoc = await db.collection('companies').doc(companyId).collection('settings').doc('company').get();
    const comp = compDoc.exists ? compDoc.data() : {};
    const on = companyId === JTXD_COMPANY_ID ? comp.proposalAutoInvoice !== false : comp.proposalAutoInvoice === true;
    if (!on && !manual) return null;
    const claimed = await db.runTransaction(async tx => {
      const s = await tx.get(propRef); const d = s.data() || {};
      if (d.depositInvoiceId || (d.autoInvoiceStartedAt && !manual)) return false;
      tx.update(propRef, { autoInvoiceStartedAt: Date.now() }); return true;
    });
    if (!claimed) return null;
    try {
      const job = (await jobRef.get()).data() || {};
      const snap = after.snapshot || {};
      const total = round2(Number(snap.grandTotal) || Number(job.estPrice) || 0);
      if (!(total > 0)) { await log('invoice_auto_skipped', 'Proposal signed, but no deposit invoice was made automatically: the signed proposal has no total. Make it from the Invoices tab.'); return null; }
      let stages = proposalStages(job.paymentSchedule && job.paymentSchedule.type && job.paymentSchedule.type !== 'none' ? job.paymentSchedule : snap.paymentSchedule);
      let assumed = false;
      if (!stages.length) { stages = [{ pct: 50, label: 'Deposit' }, { pct: 50, label: 'Final Payment' }]; assumed = true; }
      const first = stages[0];
      const invSnap = await jobRef.collection('invoices').get();
      // Already billed the deposit by hand? Don't double it.
      const hasDeposit = invSnap.docs.some(d => { const x = d.data(); return x.proposalId === proposalId || /deposit|payment in full/i.test(String(x.type || '') + ' ' + ((x.lineItems || [])[0] || {}).desc); });
      if (hasDeposit) { await log('invoice_auto_skipped', 'Proposal signed; a deposit invoice already exists on this job, so no new one was made.'); return null; }
      const used = new Set(invSnap.docs.map(d => String(d.data().number || '')));
      const base = String(job.jobNumber || 'INV');
      let n = invSnap.docs.length + 1, number;
      do { number = base + '-' + String(n).padStart(3, '0'); n++; } while (used.has(number));
      const amount = round2(total * first.pct / 100);
      const desc = first.label + (first.pct < 100 ? ` (${first.pct}% of $${total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})` : '');
      const invRef = await jobRef.collection('invoices').add({
        number, type: first.pct >= 100 ? 'Payment in Full' : 'Deposit', date: today, dueDate: today, status: 'Draft',
        lineItems: [{ desc, qty: 1, rate: amount }], subtotal: amount, taxRate: 0, taxAmt: 0, total: amount, amtPaid: 0,
        paidDate: '', payMethod: '', paymentLink: '',
        notes: (first.pct < 100 ? 'Deposit to get your project on the schedule. ' : '') + 'Due on receipt.',
        proposalId, scheduleStage: 0, companyId, autoCreated: true,
        createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: 'Proposal signed (auto)', updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await propRef.update({ depositInvoiceId: invRef.id });
      let acctUrl = '', acctNote = '';
      try {
        const xs = await xeroGetSettings(companyId);
        if (xs.connected && xs.setupDone) { const r = await syncInvoiceToXero(companyId, jobId, invRef.id); acctUrl = (r && r.onlineUrl) || ''; acctNote = ' and sent to Xero'; }
        else if (await qboConnected(companyId)) { const q = await syncInvoiceToQbo(companyId, jobId, invRef.id); acctNote = ' and sent to QuickBooks'; if (q && q.qbPaymentLink) acctUrl = 'QBO:' + q.qbPaymentLink; }
      } catch (e) { acctNote = ' — could not send to accounting: ' + e.message; }
      await log('invoice_created', `Customer signed the proposal — ${first.label.toLowerCase()} invoice ${number} created for $${amount.toFixed(2)}${acctNote}.` + (assumed ? ' No payment schedule was set on this job, so 50% was used.' : ''));
      await autoEmailInvoice(companyId, jobId, invRef.id, acctUrl, {
        who: 'Proposal signed (auto)', reason: 'the customer signed the proposal',
        intro: first.pct >= 100 ? 'Thank you for approving your proposal! Your invoice is below.' : 'Thank you for approving your proposal! Your deposit invoice is below. Once it is paid, we will get your project on the schedule.',
      });
    } catch (e) {
      console.error('proposalAutoInvoice failed', e.message);
      await log('invoice_auto_failed', 'Proposal signed, but the deposit invoice could not be made automatically: ' + e.message + '. Make it from the Invoices tab.');
    }
    return null;
}

// Called by the Stripe webhook after a card payment is recorded.
async function xeroAfterPayment(companyId, jobId, invoiceId) {
  try {
    const s = await xeroGetSettings(companyId);
    if (!s.connected || !s.setupDone) return;
    await syncInvoiceToXero(companyId, jobId, invoiceId);
  } catch (e) {
    console.error('Xero sync after payment failed (payment still recorded in JOBSMETRIX):', e.message);
  }
}

// ════════════════════════════════════════════════════
// ── Stripe payment link + webhook ────────────────────
// Replaces QuickBooks Payments as the customer-facing payment
// processor. Money goes Stripe -> Bluevine directly (payout bank
// account is a Stripe Dashboard setting, not something this code
// controls) instead of routing through QuickBooks Checking/Green Dot.
// QBO connection is untouched - still used for bookkeeping via
// syncInvoiceToQbo() above, now triggered by the Stripe webhook
// instead of only the manual "Push to QuickBooks" button.
// ════════════════════════════════════════════════════

// Callable - creates a Stripe Checkout Session for whatever balance is
// still owed on this invoice (total - amtPaid), stores the resulting
// URL in the existing `paymentLink` field (already the field the
// client prioritizes over qbPaymentLink everywhere - see
// kytrac-app.js's "Pay Now" button logic), so no client/email changes
// are needed at all to start using it.
exports.createStripePaymentLink = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId, jobId, invoiceId } = data;
  if (!companyId || !jobId || !invoiceId) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing companyId/jobId/invoiceId.');
  }
  if (context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }

  const db = admin.firestore();
  const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
  const invRef = jobRef.collection('invoices').doc(invoiceId);
  const [jobDoc, invDoc] = await Promise.all([jobRef.get(), invRef.get()]);
  if (!jobDoc.exists) throw new functions.https.HttpsError('not-found', 'Job not found.');
  if (!invDoc.exists) throw new functions.https.HttpsError('not-found', 'Invoice not found.');
  const job = jobDoc.data();
  const inv = invDoc.data();

  const total = inv.total || 0;
  const amtPaid = inv.amtPaid || 0;
  const balance = Math.round((total - amtPaid) * 100) / 100;
  if (balance <= 0) {
    throw new functions.https.HttpsError('failed-precondition', 'This invoice has no remaining balance.');
  }

  try {
    const stripe = await getStripeClientForCompany(companyId);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card', 'us_bank_account'],
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: Math.round(balance * 100), // Stripe uses cents
          product_data: {
            name: (job.name || 'Invoice') + ' - Invoice',
            description: 'Invoice #' + invoiceId.slice(-6).toUpperCase()
          }
        },
        quantity: 1
      }],
      // Metadata is how the webhook finds its way back to the right
      // invoice doc - Stripe echoes this back untouched on every event.
      metadata: { companyId, jobId, invoiceId },
      // Also stamp the same metadata onto the PaymentIntent Stripe
      // creates automatically for this session -- payment_intent.
      // succeeded/payment_intent.payment_failed events carry the
      // PaymentIntent as their payload, not the Checkout Session, so
      // without this those events would have no way back to this
      // invoice. Needed specifically for delayed-settlement methods
      // like ACH (us_bank_account above): checkout.session.completed
      // fires the moment the customer submits their bank details, but
      // the money doesn't actually land for several business days --
      // these two events are what tell us it genuinely cleared or
      // bounced, days later.
      payment_intent_data: { metadata: { companyId, jobId, invoiceId } },
      success_url: 'https://jobsmetrix.com/?paid=1&invoice=' + invoiceId,
      cancel_url: 'https://jobsmetrix.com/?paid=0&invoice=' + invoiceId,
    });

    await invRef.update({
      paymentLink: session.url,
      stripeCheckoutSessionId: session.id,
      stripeCheckoutSessionCreatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return { success: true, url: session.url };
  } catch (e) {
    console.error('createStripePaymentLink failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

// Deploy trigger: this comment forces a functions/** change so the new
// firebase-functions-deploy.yml workflow's path filter fires and
// actually ships createStripePaymentLinkForCO + the CO webhook routing.
exports.createStripePaymentLinkForCO = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const { companyId, jobId, coId } = data;
  if (!companyId || !jobId || !coId) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing companyId/jobId/coId.');
  }
  if (context.auth.token.companyId !== companyId) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member of this company.');
  }

  const db = admin.firestore();
  const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
  // NOTE: the change order subcollection is 'changeorders' (all lowercase)
  // -- this is the name actually used when change orders are created and
  // read everywhere else in the client. A handful of older client call
  // sites use the camelCase 'changeOrders' instead, which silently reads
  // an empty collection; that's a pre-existing mismatch worth fixing
  // separately, not introduced here.
  const coRef = jobRef.collection('changeorders').doc(coId);
  const [jobDoc, coDoc] = await Promise.all([jobRef.get(), coRef.get()]);
  if (!jobDoc.exists) throw new functions.https.HttpsError('not-found', 'Job not found.');
  if (!coDoc.exists) throw new functions.https.HttpsError('not-found', 'Change order not found.');
  const job = jobDoc.data();
  const co = coDoc.data();

  const total = co.amount || 0;
  const amtPaid = co.amtPaid || 0;
  const balance = Math.round((total - amtPaid) * 100) / 100;
  if (balance <= 0) {
    throw new functions.https.HttpsError('failed-precondition', 'This change order has no remaining balance.');
  }

  try {
    const stripe = await getStripeClientForCompany(companyId);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card', 'us_bank_account'],
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: Math.round(balance * 100), // Stripe uses cents
          product_data: {
            name: (job.name || 'Change Order') + ' - Change Order',
            description: (co.coNumber || 'CO') + (co.title ? ': ' + co.title : '')
          }
        },
        quantity: 1
      }],
      // Same metadata pattern as invoices, but coId instead of invoiceId
      // -- the webhook uses whichever key is present to route the event.
      metadata: { companyId, jobId, coId },
      payment_intent_data: { metadata: { companyId, jobId, coId } },
      success_url: 'https://jobsmetrix.com/?paid=1&co=' + coId,
      cancel_url: 'https://jobsmetrix.com/?paid=0&co=' + coId,
    });

    await coRef.update({
      paymentLink: session.url,
      stripeCheckoutSessionId: session.id,
      stripeCheckoutSessionCreatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return { success: true, url: session.url };
  } catch (e) {
    console.error('createStripePaymentLinkForCO failed:', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
});

// Raw HTTP endpoint - Stripe calls this directly (no Firebase Auth
// context at all), so this must verify the request really came from
// Stripe using the webhook signing secret, not rely on any auth check.
// STRIPE_BACK_V1 (Travis 1/1/27): tell the office and the owner the moment money comes in.
// A to-do for the office (move the bucket money) and a short email to the owner and office hats.
async function stripePaidAlert(companyId, jobId, job, inv, amount, paidInFull) {
  const db = admin.firestore();
  const amt = Number(amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const who = job.client || job.name || job.jobNumber || 'A customer';
  const line = `💰 ${who} paid $${amt} on ${inv.number || 'an invoice'}${job.jobNumber ? ' (' + job.jobNumber + ')' : ''}${paidInFull ? '' : ' — part payment'}`;
  try {
    await db.collection('companies').doc(companyId).collection('todos').add({
      text: `${line}. Move the bucket money once it reaches Bluevine.`, jobId, jobName: job.jobNumber || job.name || '',
      hat: 'office', priority: 'high', done: false, source: 'stripe_paid', createdBy: 'system',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (e) { console.error('stripePaidAlert: to-do failed (non-fatal):', e.message); }
  try {
    const sgKey = process.env.SENDGRID_KEY || (functions.config().sendgrid && functions.config().sendgrid.key);
    if (!sgKey) return;
    const r = await hatRouting(db, companyId);
    const to = [...new Set([r.owner, r.office].filter(Boolean).map(e => String(e).toLowerCase()))];
    if (!to.length) return;
    await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST', headers: { Authorization: `Bearer ${sgKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: to.map(email => ({ email })) }],
        from: { email: 'travis@jtxdgroup.com', name: 'JobsMetrix' },
        subject: line,
        content: [{ type: 'text/plain', value: `${line}.\n\nIt's marked paid in JobsMetrix. You'll see "Deposited to Bluevine" on the invoice when Stripe sends the money.` }],
      }),
    });
  } catch (e) { console.error('stripePaidAlert: email failed (non-fatal):', e.message); }
}

// STRIPE_BACK_V1: Stripe sent a payout to the bank. Mark every invoice (and change order) paid
// inside it as deposited, and put one line per job on the activity feed.
async function handlePayoutPaid(event, companyId, res, stripe) {
  const po = event.data.object;
  const arrival = new Date(((po.arrival_date || po.created || Date.now() / 1000)) * 1000).toISOString().split('T')[0];
  const poAmt = ((po.amount || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const db = admin.firestore();
  const co = db.collection('companies').doc(companyId);
  try {
    let marked = 0, startingAfter;
    for (let page = 0; page < 20; page++) {
      const list = await stripe.balanceTransactions.list({ payout: po.id, limit: 100, expand: ['data.source.payment_intent'], ...(startingAfter ? { starting_after: startingAfter } : {}) });
      for (const bt of list.data) {
        const src = bt.source;
        const pi = src && typeof src === 'object' ? src.payment_intent : null;
        const md = (pi && typeof pi === 'object' && pi.metadata) || (src && src.metadata) || {};
        if (!md.jobId || (!md.invoiceId && !md.coId)) continue;
        const jobRef = co.collection('jobs').doc(md.jobId);
        const ref = md.invoiceId ? jobRef.collection('invoices').doc(md.invoiceId) : jobRef.collection('changeorders').doc(md.coId);
        const snap = await ref.get().catch(() => null);
        if (!snap || !snap.exists) continue;
        const d = snap.data() || {};
        if (d.payoutId === po.id) continue;   // already done (Stripe retried the event)
        await ref.update({ payoutId: po.id, depositedDate: arrival, depositedAmount: Math.round(bt.net) / 100, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
        const net = (Math.round(bt.net) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        await jobRef.collection('logs').add({
          date: arrival, type: 'invoice_deposited', userName: 'Stripe (auto)', companyId,
          notes: `Deposited to Bluevine ${arrival} — $${net} from ${md.invoiceId ? (d.number || 'invoice') : (d.title || d.number || 'change order')} (payout of $${poAmt})`,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        marked++;
      }
      if (!list.has_more || !list.data.length) break;
      startingAfter = list.data[list.data.length - 1].id;
    }
    await co.collection('stripePayouts').doc(po.id).set({ amount: (po.amount || 0) / 100, arrival, status: po.status, marked, at: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return res.status(200).send(`OK - payout ${po.id}: ${marked} marked deposited.`);
  } catch (e) {
    console.error('stripeWebhook: payout.paid failed:', e.message);
    return res.status(500).send('Internal error.');
  }
}

exports.stripeWebhook = functions.runWith({ secrets: ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET', 'GMAIL_SERVICE_ACCOUNT_KEY', 'QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT'] }) /* STRIPE_KEYS_EITHER_V1: no Secret Manager QBO_TOKEN_ENCRYPTION_KEY here -- it shadowed the .env key that connectStripeAccount encrypts with */.https.onRequest(async (req, res) => { // XERO_V1: secrets for the Xero sync after a card payment
  // Which company this event belongs to determines which webhook
  // secret verifies it -- so peek at the unverified payload first just
  // to find companyId, then verify properly with that company's own
  // secret before trusting anything else in the payload.
  let peek;
  try {
    peek = JSON.parse(req.rawBody.toString('utf8'));
  } catch (e) {
    console.error('stripeWebhook: could not parse payload:', e.message);
    return res.status(400).send('Malformed payload.');
  }
  // STRIPE_BACK_V1: payout events carry no metadata, so the endpoint URL also names the company (?c=<companyId>).
  const qc = String((req.query && req.query.c) || '');
  const companyId = peek?.data?.object?.metadata?.companyId || (/^[A-Za-z0-9_-]{6,60}$/.test(qc) ? qc : '');
  if (!companyId) {
    console.error('stripeWebhook: no companyId in event metadata, cannot route it.', peek?.id);
    return res.status(200).send('No companyId in metadata, ignored.');
  }

  let stripe, webhookSecret;
  try {
    const conn = await getStripeConnection(companyId);
    if (!conn.webhookSecret) {
      console.error('stripeWebhook: company has no webhook secret configured yet:', companyId);
      return res.status(500).send('Webhook not configured for this company.');
    }
    stripe = require('stripe')(conn.secretKey);
    webhookSecret = conn.webhookSecret;
  } catch (e) {
    console.error('stripeWebhook: could not load Stripe connection for company', companyId, e.message);
    return res.status(500).send('Stripe not configured for this company: ' + String(e.message || e).slice(0, 160));
  }

  let event;
  try {
    // req.rawBody is provided automatically by Firebase Functions v1
    // (functions.https.onRequest) - signature verification needs the
    // exact raw bytes Stripe sent, not a re-serialized JSON body.
    event = stripe.webhooks.constructEvent(req.rawBody, req.headers['stripe-signature'], webhookSecret);
  } catch (e) {
    console.error('stripeWebhook: signature verification failed:', e.message);
    return res.status(400).send('Webhook signature verification failed.');
  }

  const handledTypes = ['checkout.session.completed', 'payment_intent.succeeded', 'payment_intent.payment_failed', 'payout.paid'];
  if (!handledTypes.includes(event.type)) {
    // Ack anything else so Stripe doesn't keep retrying events we
    // don't care about.
    return res.status(200).send('Ignored event type: ' + event.type);
  }

  if (event.type === 'payout.paid') {
    return handlePayoutPaid(event, companyId, res, stripe);   // STRIPE_BACK_V1
  }
  if (event.type === 'checkout.session.completed') {
    return handleCheckoutSessionCompleted(event, companyId, res);
  } else if (event.type === 'payment_intent.succeeded') {
    return handlePaymentIntentSucceeded(event, companyId, res, stripe);
  } else {
    return handlePaymentIntentFailed(event, companyId, res);
  }
});

// checkout.session.completed fires the moment the customer submits
// payment -- for card payments that's effectively "it happened," but
// for delayed-settlement methods like ACH (us_bank_account) the money
// hasn't actually moved yet and won't for several business days. This
// handler deliberately does NOT touch amtPaid or mark the invoice
// Paid -- it only records that a payment attempt is in flight, so
// nothing gets counted as collected revenue (feeding the 7-bucket
// waterfall, sub-account transfers, etc.) before it's genuinely real
// money in the bank. The actual financial recording happens in
// handlePaymentIntentSucceeded below, once Stripe confirms it cleared.
async function handleCheckoutSessionCompleted(event, companyId, res) {
  const session = event.data.object;
  const { jobId, invoiceId, coId } = session.metadata || {};
  if (coId) return handleCOCheckoutSessionCompleted(session, companyId, jobId, coId, res);
  if (!jobId || !invoiceId) {
    console.error('stripeWebhook: checkout.session.completed missing metadata.', session.id);
    return res.status(200).send('Missing metadata, ignored.');
  }
  try {
    const db = admin.firestore();
    const invRef = db.collection('companies').doc(companyId)
      .collection('jobs').doc(jobId).collection('invoices').doc(invoiceId);
    const invDoc = await invRef.get();
    if (!invDoc.exists) {
      console.error('stripeWebhook: invoice not found', companyId, jobId, invoiceId);
      return res.status(200).send('Invoice not found, ignored.');
    }
    const curInv = invDoc.data() || {};
    const sessUpd = {
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: session.payment_intent || null,
      stripeCheckoutCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (curInv.status !== 'Paid') sessUpd.status = 'Processing';   // STRIPE_BACK_V1: never knock a Paid invoice back
    await invRef.update(sessUpd);
    // STRIPE_BACK_V1: a bank payment takes days to clear; say so on the activity feed.
    if (session.payment_status !== 'paid' && curInv.status !== 'Paid') {
      try {
        const amt = ((session.amount_total || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        await invRef.parent.parent.collection('logs').add({
          date: new Date().toISOString().split('T')[0], type: 'invoice_processing', userName: 'Stripe (auto)', companyId,
          notes: `Bank payment started — $${amt} on ${curInv.number || 'invoice'}, clearing (about 4 business days)`,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (e) { console.error('stripeWebhook: processing log failed (non-fatal):', e.message); }
    }
    return res.status(200).send('OK - marked Processing, awaiting settlement.');
  } catch (e) {
    console.error('stripeWebhook: checkout.session.completed processing failed:', e.message);
    return res.status(500).send('Internal error.');
  }
}

// The REAL "money actually landed" event. This is where amtPaid,
// status='Paid', the real Stripe fee, the QBO sync, and the customer
// confirmation email all happen -- moved here from
// checkout.session.completed specifically so nothing downstream
// (Financials, the COO Budget waterfall, sub-account transfer
// prompts) ever treats a pending ACH transfer as collected before it
// genuinely is.
async function handlePaymentIntentSucceeded(event, companyId, res, stripe) {
  const pi = event.data.object;
  const { jobId, invoiceId, coId } = pi.metadata || {};
  if (coId) return handleCOPaymentIntentSucceeded(pi, companyId, jobId, coId, res, stripe);
  if (!jobId || !invoiceId) {
    console.error('stripeWebhook: payment_intent.succeeded missing metadata.', pi.id);
    return res.status(200).send('Missing metadata, ignored.');
  }

  try {
    const db = admin.firestore();
    const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
    const invRef = jobRef.collection('invoices').doc(invoiceId);
    const [jobDoc, invDoc] = await Promise.all([jobRef.get(), invRef.get()]);
    if (!invDoc.exists) {
      console.error('stripeWebhook: invoice not found', companyId, jobId, invoiceId);
      return res.status(200).send('Invoice not found, ignored.');
    }
    const job = jobDoc.exists ? jobDoc.data() : {};
    const inv = invDoc.data();

    const amountPaidNow = (pi.amount_received || pi.amount || 0) / 100; // cents -> dollars
    const newAmtPaid = Math.round(((inv.amtPaid || 0) + amountPaidNow) * 100) / 100;
    const total = inv.total || 0;

    // Real Stripe processing fee for THIS specific payment, not an
    // estimated 2.9%+$0.30.
    let stripeFee = null, stripeNetAmount = null;
    try {
      const piFull = await stripe.paymentIntents.retrieve(pi.id, {
        expand: ['latest_charge.balance_transaction'],
      });
      const bt = piFull.latest_charge?.balance_transaction;
      if (bt) {
        stripeFee = Math.round(bt.fee) / 100;
        stripeNetAmount = Math.round(bt.net) / 100;
      }
    } catch (feeErr) {
      console.error('stripeWebhook: could not retrieve real fee (payment still recorded):', feeErr.message);
    }

    const update = {
      amtPaid: newAmtPaid,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      stripePaymentIntentId: pi.id,
      stripeLastPaidAt: admin.firestore.FieldValue.serverTimestamp(),
      paymentMethod: 'Card / Online (Stripe)'
    };
    if (stripeFee !== null) {
      update.stripeFeeTotal = Math.round(((inv.stripeFeeTotal || 0) + stripeFee) * 100) / 100;
      update.stripeNetTotal = Math.round(((inv.stripeNetTotal || 0) + stripeNetAmount) * 100) / 100;
    }
    if (newAmtPaid >= total) {
      update.status = 'Paid';
      update.paidDate = new Date().toISOString().split('T')[0];
    }
    await invRef.update(update);

    // DEPOSIT_COL_V1 (10/22/26): a signed job waiting on its deposit moves
    // to To Be Scheduled once a payment comes in -- same forward-only
    // advance the manual Mark Paid does. Never moves a job backwards.
    if (QBO_PULL_EARLY_STATUSES.includes(job.status || '') && amountPaidNow > 0) {
      try {
        await jobRef.update({ status: 'To Be Scheduled', statusDate: new Date().toISOString().split('T')[0],
          updatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: 'Stripe (auto)' });
        await jobRef.collection('logs').add({
          date: new Date().toISOString().split('T')[0], type: 'status_change', userName: 'Stripe (auto)', companyId,
          notes: `Deposit received — moved from ${job.status} to To Be Scheduled`,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (stErr) { console.error('stripeWebhook: status advance failed (non-fatal):', stErr.message); }
    }

    try {
      const amtStr = amountPaidNow.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2});
      const feeNote = stripeFee !== null ? ` (Stripe fee: $${stripeFee.toFixed(2)}, net $${stripeNetAmount.toFixed(2)})` : '';
      await db.collection('companies').doc(companyId)
        .collection('jobs').doc(jobId).collection('logs').add({
          date: new Date().toISOString().split('T')[0],
          notes: `Invoice ${inv.number || ''} paid — $${amtStr} (Stripe)${feeNote}`.replace('  ', ' ').trim(),
          type: 'invoice_paid',
          userName: 'Stripe (auto)',
          companyId,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
    } catch (logErr) {
      console.error('stripeWebhook: activity log write failed (non-fatal):', logErr.message);
    }

    await stripePaidAlert(companyId, jobId, job, inv, amountPaidNow, newAmtPaid >= total);   // STRIPE_BACK_V1

    // Best-effort payment confirmation email -- separate from
    // whatever Stripe's own receipt settings do (Settings > Emails >
    // Successful payments controls the actual card-network-compliant
    // receipt). A failure here should never fail the webhook itself;
    // the payment is already correctly recorded either way.
    try {
      const customerEmail = job.email || job.clientEmail || '';
      if (customerEmail) {
        await sendPaymentConfirmationEmail(companyId, job, inv, amountPaidNow, jobId, invoiceId);
      }
    } catch (emailErr) {
      console.error('stripeWebhook: confirmation email failed (non-fatal):', emailErr.message);
    }

    // Sync to QBO for bookkeeping - best-effort.
    try {
      if (await qboConnected(companyId)) await syncInvoiceToQbo(companyId, jobId, invoiceId);
    } catch (e) {
      console.error('stripeWebhook: QBO sync failed (payment still recorded in JOBSMETRIX):', e.message);
    }
    // XERO_V1: apply the payment and its Stripe fee in Xero - best-effort.
    await xeroAfterPayment(companyId, jobId, invoiceId);

    return res.status(200).send('OK');
  } catch (e) {
    console.error('stripeWebhook: payment_intent.succeeded processing failed:', e.message);
    return res.status(500).send('Internal error.');
  }
}

// The bounce/decline case -- most relevant for ACH, which can fail
// days after checkout.session.completed already fired (insufficient
// funds, wrong account/routing number, account closed, etc). Since
// handleCheckoutSessionCompleted never touched amtPaid, there's
// nothing to reverse here -- just flip the status to a distinct
// "Payment Failed" (not silently back to unpaid) so it's obvious in
// the UI that a payment was actually attempted and didn't go through,
// not just that the invoice was never sent a link.
async function handlePaymentIntentFailed(event, companyId, res) {
  const pi = event.data.object;
  const { jobId, invoiceId, coId } = pi.metadata || {};
  if (coId) return handleCOPaymentIntentFailed(pi, companyId, jobId, coId, res);
  if (!jobId || !invoiceId) {
    console.error('stripeWebhook: payment_intent.payment_failed missing metadata.', pi.id);
    return res.status(200).send('Missing metadata, ignored.');
  }
  try {
    const db = admin.firestore();
    const invRef = db.collection('companies').doc(companyId)
      .collection('jobs').doc(jobId).collection('invoices').doc(invoiceId);
    const invDoc = await invRef.get();
    if (!invDoc.exists) {
      console.error('stripeWebhook: invoice not found', companyId, jobId, invoiceId);
      return res.status(200).send('Invoice not found, ignored.');
    }
    const failureReason = pi.last_payment_error?.message || 'Unknown reason';
    await invRef.update({
      status: 'Payment Failed',
      stripePaymentFailureReason: failureReason,
      stripePaymentFailedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    try {
      await db.collection('companies').doc(companyId)
        .collection('jobs').doc(jobId).collection('logs').add({
          date: new Date().toISOString().split('T')[0],
          notes: `Payment attempt FAILED on invoice — ${failureReason}`,
          type: 'invoice_payment_failed',
          userName: 'Stripe (auto)',
          companyId,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
    } catch (logErr) {
      console.error('stripeWebhook: activity log write failed (non-fatal):', logErr.message);
    }
    return res.status(200).send('OK - marked Payment Failed.');
  } catch (e) {
    console.error('stripeWebhook: payment_intent.payment_failed processing failed:', e.message);
    return res.status(500).send('Internal error.');
  }
}

// ---- Change Order payment handlers, mirroring the invoice ones above ----
// Same three-stage lifecycle (Processing -> Paid, or -> Payment Failed),
// same real-fee tracking. Deliberately skips syncInvoiceToQbo -- that's
// invoice-specific bookkeeping sync, not something change orders push to
// QBO today.

async function handleCOCheckoutSessionCompleted(session, companyId, jobId, coId, res) {
  if (!jobId || !coId) {
    console.error('stripeWebhook: CO checkout.session.completed missing metadata.', session.id);
    return res.status(200).send('Missing metadata, ignored.');
  }
  try {
    const db = admin.firestore();
    const coRef = db.collection('companies').doc(companyId)
      .collection('jobs').doc(jobId).collection('changeorders').doc(coId);
    const coDoc = await coRef.get();
    if (!coDoc.exists) {
      console.error('stripeWebhook: change order not found', companyId, jobId, coId);
      return res.status(200).send('Change order not found, ignored.');
    }
    await coRef.update({
      status: 'Processing',
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: session.payment_intent || null,
      stripeCheckoutCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return res.status(200).send('OK - CO marked Processing, awaiting settlement.');
  } catch (e) {
    console.error('stripeWebhook: CO checkout.session.completed processing failed:', e.message);
    return res.status(500).send('Internal error.');
  }
}

async function handleCOPaymentIntentSucceeded(pi, companyId, jobId, coId, res, stripe) {
  if (!jobId || !coId) {
    console.error('stripeWebhook: CO payment_intent.succeeded missing metadata.', pi.id);
    return res.status(200).send('Missing metadata, ignored.');
  }
  try {
    const db = admin.firestore();
    const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
    const coRef = jobRef.collection('changeorders').doc(coId);
    const [jobDoc, coDoc] = await Promise.all([jobRef.get(), coRef.get()]);
    if (!coDoc.exists) {
      console.error('stripeWebhook: change order not found', companyId, jobId, coId);
      return res.status(200).send('Change order not found, ignored.');
    }
    const job = jobDoc.exists ? jobDoc.data() : {};
    const co = coDoc.data();

    const amountPaidNow = (pi.amount_received || pi.amount || 0) / 100;
    const newAmtPaid = Math.round(((co.amtPaid || 0) + amountPaidNow) * 100) / 100;
    const total = co.amount || 0;

    let stripeFee = null, stripeNetAmount = null;
    try {
      const piFull = await stripe.paymentIntents.retrieve(pi.id, {
        expand: ['latest_charge.balance_transaction'],
      });
      const bt = piFull.latest_charge?.balance_transaction;
      if (bt) {
        stripeFee = Math.round(bt.fee) / 100;
        stripeNetAmount = Math.round(bt.net) / 100;
      }
    } catch (feeErr) {
      console.error('stripeWebhook: CO could not retrieve real fee (payment still recorded):', feeErr.message);
    }

    const update = {
      amtPaid: newAmtPaid,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      stripePaymentIntentId: pi.id,
      stripeLastPaidAt: admin.firestore.FieldValue.serverTimestamp(),
      paymentMethod: 'Card / Online (Stripe)'
    };
    if (stripeFee !== null) {
      update.stripeFeeTotal = Math.round(((co.stripeFeeTotal || 0) + stripeFee) * 100) / 100;
      update.stripeNetTotal = Math.round(((co.stripeNetTotal || 0) + stripeNetAmount) * 100) / 100;
    }
    if (newAmtPaid >= total) {
      update.status = 'Paid';
      update.paidDate = new Date().toISOString().split('T')[0];
    }
    await coRef.update(update);

    try {
      const amtStr = amountPaidNow.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2});
      const feeNote = stripeFee !== null ? ` (Stripe fee: $${stripeFee.toFixed(2)}, net $${stripeNetAmount.toFixed(2)})` : '';
      await db.collection('companies').doc(companyId)
        .collection('jobs').doc(jobId).collection('logs').add({
          date: new Date().toISOString().split('T')[0],
          notes: `Change Order ${co.coNumber || ''} paid — $${amtStr} (Stripe)${feeNote}`.replace('  ', ' ').trim(),
          type: 'co_paid',
          userName: 'Stripe (auto)',
          companyId,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
    } catch (logErr) {
      console.error('stripeWebhook: CO activity log write failed (non-fatal):', logErr.message);
    }

    try {
      const customerEmail = job.email || job.clientEmail || '';
      if (customerEmail) {
        await sendPaymentConfirmationEmail(companyId, job, co, amountPaidNow, jobId, coId, co.coNumber || 'Change Order');
      }
    } catch (emailErr) {
      console.error('stripeWebhook: CO confirmation email failed (non-fatal):', emailErr.message);
    }

    return res.status(200).send('OK');
  } catch (e) {
    console.error('stripeWebhook: CO payment_intent.succeeded processing failed:', e.message);
    return res.status(500).send('Internal error.');
  }
}

async function handleCOPaymentIntentFailed(pi, companyId, jobId, coId, res) {
  if (!jobId || !coId) {
    console.error('stripeWebhook: CO payment_intent.payment_failed missing metadata.', pi.id);
    return res.status(200).send('Missing metadata, ignored.');
  }
  try {
    const db = admin.firestore();
    const coRef = db.collection('companies').doc(companyId)
      .collection('jobs').doc(jobId).collection('changeorders').doc(coId);
    const coDoc = await coRef.get();
    if (!coDoc.exists) {
      console.error('stripeWebhook: change order not found', companyId, jobId, coId);
      return res.status(200).send('Change order not found, ignored.');
    }
    const failureReason = pi.last_payment_error?.message || 'Unknown reason';
    await coRef.update({
      status: 'Payment Failed',
      stripePaymentFailureReason: failureReason,
      stripePaymentFailedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    try {
      await db.collection('companies').doc(companyId)
        .collection('jobs').doc(jobId).collection('logs').add({
          date: new Date().toISOString().split('T')[0],
          notes: `Payment attempt FAILED on change order — ${failureReason}`,
          type: 'co_payment_failed',
          userName: 'Stripe (auto)',
          companyId,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
    } catch (logErr) {
      console.error('stripeWebhook: CO activity log write failed (non-fatal):', logErr.message);
    }
    return res.status(200).send('OK - CO marked Payment Failed.');
  } catch (e) {
    console.error('stripeWebhook: CO payment_intent.payment_failed processing failed:', e.message);
    return res.status(500).send('Internal error.');
  }
}

// Sends a "Payment Received" confirmation using the exact same
// branded-HTML-wrapper + SendGrid REST pattern sendJobspanEmail uses
// (that function is a callable, meant to be invoked from the client
// with an authenticated user -- this webhook has neither, so this
// reimplements the same send logic directly rather than trying to
// invoke that function cross-function).
async function sendPaymentConfirmationEmail(companyId, job, inv, amountPaidNow, jobId, invoiceId, docLabelOverride) {
  const sgKey = process.env.SENDGRID_KEY || (functions.config().sendgrid && functions.config().sendgrid.key);
  if (!sgKey) return; // Not configured -- skip silently, this is best-effort

  const db = admin.firestore();
  let companyName = 'JTXD Contracting', _pcCoEmail = '';
  try {
    const settDoc = await db.collection('companies').doc(companyId).collection('settings').doc('company').get();
    if (settDoc.exists) { companyName = settDoc.data().companyName || companyName; _pcCoEmail = settDoc.data().email || ''; }
  } catch(e) {}
  // LICENSED_TENANT_V1: another company's customer replies to that company,
  // and the audit copy goes to that company, never to JTXD.
  const _pcJTXD = companyId === 'mtOiSAzppjVbxKdHRJBH';
  const _pcBcc = _pcJTXD ? 'travis@jtxdgroup.com' : _pcCoEmail;
  const _pcReply = _pcJTXD ? 'travis@jtxdgroup.com' : (_pcCoEmail || 'travis@jtxdgroup.com');

  const customerEmail = job.email || job.clientEmail || '';
  const customerName = job.client || 'Customer';
  const invNum = docLabelOverride || inv.number || 'Invoice';
  const amtStr = amountPaidNow.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2});

  const bodyHtml = `<p>Hi ${customerName},</p>
    <p>This confirms we've received your payment of <strong>$${amtStr}</strong> toward ${invNum}${job.name ? ' for ' + job.name : ''}.</p>
    <p>Thank you!</p>`;

  const brandedHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;max-width:600px;width:100%">
        <tr><td style="background:#04121f;padding:24px 32px;text-align:center">
          <span style="color:#d97706;font-size:1.3rem;font-weight:800;letter-spacing:.02em">${companyName}</span>
        </td></tr>
        <tr><td style="padding:32px;color:#1a1a1a;font-size:15px;line-height:1.6">${bodyHtml}</td></tr>
        <tr><td style="background:#f9f9f9;padding:20px 32px;text-align:center;font-size:12px;color:#888;border-top:1px solid #eee">
          This email was sent by ${companyName} via JobsMetrix.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  if (!_pcJTXD) {
    if (!customerEmail) return;
    try {
      const gmail = await getGmailClient(TENANT_SEND_AS);
      const raw = buildRawMessage({ to: customerEmail, cc: job.email2, toName: customerName, bccEmail: _pcBcc || undefined, replyTo: _pcCoEmail || undefined,
        fromName: companyName, fromEmail: TENANT_SEND_AS, subject: `Payment Received — ${invNum}`, bodyHtml: brandedHtml,
        bodyText: `Hi ${customerName}, this confirms we've received your payment of $${amtStr} toward ${invNum}. Thank you!` });
      await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
    } catch (e) { console.error('sendPaymentConfirmationEmail (tenant) failed', companyId, e.message); }
    return;
  }
  const payload = {
    personalizations: [{ to: [{ email: customerEmail, name: customerName }], ...(secondEmail(job.email2, customerEmail) && secondEmail(job.email2, customerEmail).toLowerCase() !== String(_pcBcc || '').toLowerCase() ? { cc: [{ email: secondEmail(job.email2, customerEmail) }] } : {}), ...(_pcBcc && _pcBcc.toLowerCase() !== String(customerEmail).toLowerCase() ? { bcc: [{ email: _pcBcc }] } : {}) }],
    from: { email: 'travis@jtxdgroup.com', name: companyName },
    reply_to: { email: _pcReply, name: companyName },
    subject: `Payment Received — ${invNum}`,
    content: [
      { type: 'text/plain', value: `We've received your payment of $${amtStr} toward ${invNum}. Thank you!` },
      { type: 'text/html', value: brandedHtml }
    ]
  };

  await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${sgKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

exports.sendMessageNotificationSms = functions.firestore
  .document('companies/{companyId}/jobs/{jobId}/messages/{messageId}')
  .onCreate(async (snap, context) => {
    const msg = snap.data();
    if (!msg || msg.notifyStatus !== 'pending' || !Array.isArray(msg.notifyTargets) || !msg.notifyTargets.length) {
      return null;
    }

    const plivoSetup = context.params.companyId === JTXD_COMPANY_ID ? getPlivoClient() : null;
    if (!plivoSetup) {
      console.warn('Plivo not configured (PLIVO_AUTH_ID/PLIVO_AUTH_TOKEN/PLIVO_FROM missing) - skipping SMS, marking as skipped.');
      return snap.ref.update({ notifyStatus: 'skipped_no_plivo_config' });
    }

    const { companyId, jobId } = context.params;

    // Pull job + company name for a useful message body
    const [jobDoc, companyDoc] = await Promise.all([
      admin.firestore().collection('companies').doc(companyId).collection('jobs').doc(jobId).get(),
      admin.firestore().collection('companies').doc(companyId).collection('settings').doc('company').get()
    ]);
    const jobName = jobDoc.exists ? (jobDoc.data().name || 'a job') : 'a job';
    const companyName = companyDoc.exists ? (companyDoc.data().name || 'JOBSpan') : 'JOBSpan';

    const senderLabel = msg.fromCustomer ? 'Customer' : (msg.authorName || 'Team');
    const smsBody = `[${companyName}] ${senderLabel} on ${jobName}: ${(msg.text || '').slice(0, 300)}`;

    const results = [];
    for (const target of msg.notifyTargets) {
      if (!target.phone) { results.push({ ...target, status: 'skipped_no_phone' }); continue; }
      try {
        await plivoSetup.client.messages.create(plivoSetup.from, target.phone, smsBody);
        results.push({ ...target, status: 'sent' });
      } catch (err) {
        console.error('Plivo send failed for', target.phone, err.message);
        results.push({ ...target, status: 'failed', error: err.message });
      }
    }

    const anySent = results.some(r => r.status === 'sent');
    return snap.ref.update({
      notifyStatus: anySent ? 'sent' : 'failed',
      notifyResults: results,
      notifiedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  });

// plivoInboundSms -- NEW, 2026-09-26. The genuinely new half: a customer's
// real text-message reply to your business number. Plivo POSTs
// form-encoded From/To/Text (confirmed against Plivo's current docs, not
// assumed from Twilio's shape) to whatever URL this function deploys to
// -- that URL gets configured as the "Message URL" on the Plivo
// Application tied to your number.
//
// Matches the inbound number against job.phone. If more than one job
// shares that phone number (a repeat customer), picks the most recently
// updated one rather than guessing wrong or breaking -- flagged here so
// it's a known, deliberate choice, not silently arbitrary.
exports.plivoInboundSms = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'] }).https.onRequest(async (req, res) => {
  const from = req.body.From || req.query.From;
  const text = req.body.Text || req.query.Text;
  if (!from || !text) { res.status(200).send('ignored'); return; }

  // KYTLEAD_V2: a reply from a lead is logged on the lead and pauses its
  // automatic follow-ups. Job matching below still runs as before.
  try { await kl2InboundText(from, text); } catch (e) { console.error('kl2InboundText failed', e.message); }

  const db = admin.firestore();
  const companiesSnap = await db.collection('companies').get();

  let matchedJob = null, matchedCompanyId = null;
  for (const companyDoc of companiesSnap.docs) {
    const jobsSnap = await companyDoc.ref.collection('jobs')
      .where('phone', '==', from)
      .orderBy('updatedAt', 'desc')
      .limit(1)
      .get();
    if (!jobsSnap.empty) {
      matchedJob = jobsSnap.docs[0];
      matchedCompanyId = companyDoc.id;
      break;
    }
  }

  if (!matchedJob) {
    console.warn('plivoInboundSms: no job found with phone', from);
    res.status(200).send('no match');
    return;
  }

  await matchedJob.ref.collection('messages').add({
    text,
    authorEmail: '',
    authorName: matchedJob.data().client || 'Customer',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    createdMs: Date.now(),
    companyId: matchedCompanyId,
    fromCustomer: true,
    visibleToCustomer: true,
    notifyTargets: [], // this message IS the notification -- don't re-text
    notifyStatus: 'none',
  });

  res.status(200).send('received');
});

// ════════════════════════════════════════════════════
// ── sendJobspanEmail ─────────────────────────────────
// Sends transactional email via SendGrid from travis@jtxdgroup.com.
// Called by the client for: lien waivers, invoices, proposals.
//
// ONE-TIME SETUP (on Mac with Firebase CLI):
//   firebase functions:config:set sendgrid.key="SG.your_key_here"
//   firebase deploy --only functions:sendJobspanEmail
//
// Config key: sendgrid.key
// ════════════════════════════════════════════════════
exports.sendJobspanEmailSendGridBackup = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  }

  const { to, toName, subject, bodyHtml, bodyText, replyTo, docType, jobId } = data;

  if (!to || !subject || (!bodyHtml && !bodyText)) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing required email fields.');
  }

  // Verify caller is a member of the company the job belongs to
  const companyId = context.auth.token.companyId;
  if (!companyId) {
    throw new functions.https.HttpsError('permission-denied', 'No company association found.');
  }

  const sgKey = process.env.SENDGRID_KEY || (functions.config().sendgrid && functions.config().sendgrid.key);
  if (!sgKey) {
    throw new functions.https.HttpsError('internal', 'SendGrid not configured. Set sendgrid.key in Firebase config.');
  }

  // Branded HTML wrapper
  const db = admin.firestore();
  let companyName = 'JTXD Contracting';
  let companyLogo = '';
  try {
    const settDoc = await db.collection('companies').doc(companyId)
      .collection('settings').doc('company').get();
    if (settDoc.exists) {
      companyName = settDoc.data().companyName || companyName;
      companyLogo = settDoc.data().logoUrl || '';
    }
  } catch(e) {}

  const brandedHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;max-width:600px;width:100%">
        <!-- Header -->
        <tr><td style="background:#04121f;padding:24px 32px;text-align:center">
          ${companyLogo ? `<img src="${companyLogo}" style="height:48px;margin-bottom:8px"><br>` : ''}
          <span style="color:#d97706;font-size:1.3rem;font-weight:800;letter-spacing:.02em">${companyName}</span>
        </td></tr>
        <!-- Body -->
        <tr><td style="padding:32px;color:#1a1a1a;font-size:15px;line-height:1.6">
          ${bodyHtml || `<p>${bodyText}</p>`}
        </td></tr>
        <!-- Footer -->
        <tr><td style="background:#f9f9f9;padding:20px 32px;text-align:center;font-size:12px;color:#888;border-top:1px solid #eee">
          This email was sent by ${companyName} via JobsMetrix.<br>
          Questions? Reply to this email or contact us directly.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  // Send via SendGrid REST API
  // native fetch available in Node 20
  const payload = {
    personalizations: [{
      to: [{ email: to, name: toName || to }],
      // BCC yourself a copy of every email sent through this function --
      // proposals, invoices, change orders, all of it -- so there's a
      // real, independent record that a send actually happened and what
      // it contained, rather than relying on the customer to say
      // whether or not they got it. BCC means the customer never sees
      // this address on the email at all.
      bcc: [{ email: 'travis@jtxdgroup.com' }]
    }],
    from: { email: 'travis@jtxdgroup.com', name: companyName },
    reply_to: { email: replyTo || 'travis@jtxdgroup.com', name: companyName },
    subject,
    content: [
      { type: 'text/plain', value: bodyText || subject },
      { type: 'text/html', value: brandedHtml }
    ]
  };

  let sgRes;
  try {
    sgRes = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${sgKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    // The request itself failed (network blip, timeout, DNS) rather than
    // coming back with a bad status — without this catch, that's an
    // uncaught exception and Firebase masks it as a bare "internal"
    // error with zero detail on the client. Surface it instead.
    console.error('SendGrid request failed:', e.message);
    throw new functions.https.HttpsError('internal', `Email send failed: request error — ${e.message}`);
  }

  if (!sgRes.ok) {
    const errText = await sgRes.text();
    console.error('SendGrid error:', sgRes.status, errText);
    throw new functions.https.HttpsError('internal', `Email send failed: SendGrid ${sgRes.status} — ${errText.slice(0, 200)}`);
  }

  // Log the send to Firestore for audit trail
  if (jobId && docType) {
    try {
      await db.collection('companies').doc(companyId)
        .collection('emailLog').add({
          jobId, docType, to, subject,
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          sentBy: context.auth.token.email || '',
          status: 'sent'
        });
    } catch(e) {}
  }

  return { success: true, message: `Email sent to ${to}` };
});

// ============================================================================
// sendJobspanEmailGmail — deployed as a NEW, separate function first
//
// Deliberately named differently from sendJobspanEmail so it can be tested
// for real (send yourself a test email, check formatting/BCC/log) before
// doing the actual cutover. Once confirmed working: rename this export to
// sendJobspanEmail and delete/comment out the old SendGrid version. Don't
// swap blind -- verify first, same reasoning as everything else tonight.
//
// This matches the REAL sendJobspanEmail's full behavior, not a partial
// reconstruction:
//   - same params (to, toName, subject, bodyHtml, bodyText, replyTo, docType, jobId)
//   - same auth check (context.auth + companyId from the token)
//   - same company branding lookup + HTML wrapper (identical template)
//   - same BCC-to-self audit copy (now travis@7pillarsgroup.org, matching
//     the address switch -- confirm that's actually what you want the audit
//     copies going to, since the real function BCC'd jtxdgroup.com)
//   - same reply-to default
//   - same emailLog Firestore write at the end
//
// SETUP REQUIRED (Cloud Console + Workspace Admin, one-time):
//   1. console.cloud.google.com, project kytrac-72d91: APIs & Services >
//      Library > enable "Gmail API"
//   2. IAM & Admin > Service Accounts > Create Service Account (name it
//      something like "gmail-sender"). After creating it, open it > Keys >
//      Add Key > Create new key > JSON -- downloads a key file.
//   3. Copy that service account's "Client ID" (a long number, on its
//      Details page -- NOT the email address).
//   4. admin.google.com (Workspace Admin -- different site, needs your
//      Workspace admin login): Security > Access and data control > API
//      controls > Domain-wide Delegation > Add new:
//        Client ID: <paste the number from step 3>
//        OAuth Scopes: https://www.googleapis.com/auth/gmail.send
//      Authorize.
//   5. Store the downloaded JSON key as a secret:
//        firebase functions:secrets:set GMAIL_SERVICE_ACCOUNT_KEY
//      (paste the full JSON contents when prompted), or via Cloud Console >
//      Secret Manager if you prefer the UI.
//   6. npm install googleapis (in functions/, if not already there --
//      it already is, per package.json: googleapis ^140.0.0).
//   7. Deploy just this function: firebase deploy --only functions:sendJobspanEmailGmail
// ============================================================================

const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.send'];
const EMAIL_SEND_AS = 'travis@7pillarsgroup.org';

// LICENSED_TENANT_V1: JTXD sends as its own mailbox. Every other company's
// email goes out from the neutral TDX platform mailbox, with the company's
// name as the display name and the company's own email as Reply-To.
const TENANT_SEND_AS = 'itadmin@tdx-group.com';
const JTXD_COMPANY_ID = 'mtOiSAzppjVbxKdHRJBH';
function sendAsFor(companyId) { return (!companyId || companyId === JTXD_COMPANY_ID) ? EMAIL_SEND_AS : TENANT_SEND_AS; }
const _gmailClients = {};
async function getGmailClient(subject) {
  subject = subject || EMAIL_SEND_AS;
  if (_gmailClients[subject]) return _gmailClients[subject];
  const key = JSON.parse(process.env.GMAIL_SERVICE_ACCOUNT_KEY);
  const auth = new google.auth.JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: GMAIL_SCOPES,
    subject, // domain-wide delegation: send AS this Workspace user
  });
  await auth.authorize();
  _gmailClients[subject] = google.gmail({ version: 'v1', auth });
  return _gmailClients[subject];
}

// Admin check: can the platform send as the tenant mailbox? Authorizes only;
// sends nothing.
exports.tenantSenderCheck = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'] }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const em = String(context.auth.token.email || '').toLowerCase();
  if (!/@(tdx-group\.com|7pillarsgroup\.org)$/.test(em)) throw new functions.https.HttpsError('permission-denied', 'Platform admins only.');
  let clientId = '';
  try { clientId = JSON.parse(process.env.GMAIL_SERVICE_ACCOUNT_KEY).client_id || ''; } catch (e) {}
  try { await getGmailClient(TENANT_SEND_AS); return { ok: true, sender: TENANT_SEND_AS, clientId, scope: GMAIL_SCOPES.join(',') }; }
  catch (e) { return { ok: false, sender: TENANT_SEND_AS, clientId, scope: GMAIL_SCOPES.join(','), error: e.message }; }
});

function encodeSubject(subject) {
  return `=?utf-8?B?${Buffer.from(subject, 'utf-8').toString('base64')}?=`;
}

// Builds a raw RFC 2822 message with To/Bcc/Reply-To headers -- Gmail's API
// takes a full base64url-encoded MIME message, not a convenience object
// like SendGrid's {to, subject, html}.
// SECOND_EMAIL_V1: one valid address, different from the main one, or ''. Rejects anything that could add mail headers.
function secondEmail(cc, to) {
  const v = String(cc || '').trim();
  return /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(v) && v.toLowerCase() !== String(to || '').trim().toLowerCase() ? v : '';
}
function buildRawMessage({ to, cc, toName, bccEmail, replyTo, fromName, fromEmail, subject, bodyHtml, bodyText }) {
  fromEmail = fromEmail || EMAIL_SEND_AS;
  const toHeader = toName ? `"${toName}" <${to}>` : to;
  const boundary = `bnd_${Date.now()}`;

  const headers = [
    `From: "${fromName}" <${fromEmail}>`,
    `To: ${toHeader}`,
    secondEmail(cc, to) ? `Cc: ${secondEmail(cc, to)}` : null,
    bccEmail ? `Bcc: ${bccEmail}` : null,
    `Reply-To: "${fromName}" <${replyTo || fromEmail}>`,
    `Subject: ${encodeSubject(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].filter(Boolean);

  const body = [
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    bodyText || subject,
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    bodyHtml || `<p>${bodyText || ''}</p>`,
    `--${boundary}--`,
  ];

  const message = headers.join('\r\n') + '\r\n' + body.join('\r\n');

  return Buffer.from(message)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// AUTO_CO_INVOICE_EMAIL_V1: shared sender so server-side flows (auto-emailed
// change-order invoices) send the exact same branded email as the app.
async function sendBrandedEmail(companyId, { to, cc, toName, subject, bodyHtml, bodyText, replyTo, docType, jobId, sentBy }) {
  // Same branded HTML wrapper as the real sendJobspanEmail -- identical
  // template, same company name/logo lookup.
  const db = admin.firestore();
  let companyName = 'JTXD Contracting';
  let companyLogo = '';
  let companyEmail = '';
  try {
    const settDoc = await db.collection('companies').doc(companyId)
      .collection('settings').doc('company').get();
    if (settDoc.exists) {
      companyName = settDoc.data().companyName || companyName;
      companyLogo = settDoc.data().logoUrl || '';
      companyEmail = settDoc.data().email || '';
    }
  } catch (e) {}
  // LICENSED_TENANT_V1: another company's customers reply to that company,
  // and its audit copy goes to that company -- never to JTXD's inbox.
  const isJTXD = companyId === 'mtOiSAzppjVbxKdHRJBH';
  const replyToFinal = replyTo || (isJTXD ? '' : companyEmail);
  const bccFinal = isJTXD ? EMAIL_SEND_AS : (companyEmail || '');

  const brandedHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;max-width:600px;width:100%">
        <tr><td style="background:#04121f;padding:24px 32px;text-align:center">
          ${companyLogo ? `<img src="${companyLogo}" style="height:48px;margin-bottom:8px"><br>` : ''}
          <span style="color:#d97706;font-size:1.3rem;font-weight:800;letter-spacing:.02em">${companyName}</span>
        </td></tr>
        <tr><td style="padding:32px;color:#1a1a1a;font-size:15px;line-height:1.6">
          ${bodyHtml || `<p>${bodyText}</p>`}
        </td></tr>
        <tr><td style="background:#f9f9f9;padding:20px 32px;text-align:center;font-size:12px;color:#888;border-top:1px solid #eee">
          This email was sent by ${companyName} via JobsMetrix.<br>
          Questions? Reply to this email or contact us directly.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  let gmail;
  try {
    gmail = await getGmailClient(sendAsFor(companyId));
  } catch (e) {
    console.error('sendJobspanEmailGmail: Gmail client setup failed', e.message);
    throw new Error(`Gmail auth failed: ${e.message}`);
  }

  const raw = buildRawMessage({
    to, cc, toName, replyTo: replyToFinal,
    bccEmail: bccFinal, // audit copy of every send, same purpose as the
                              // real function's BCC -- now going to the new
                              // sending address itself rather than jtxdgroup.com;
                              // confirm that's actually what you want.
    fromName: companyName, fromEmail: sendAsFor(companyId),
    subject, bodyHtml: brandedHtml, bodyText,
  });

  try {
    await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
  } catch (err) {
    console.error('sendJobspanEmailGmail: send failed', err);
    throw new Error(`Email send failed: ${err.message}`);
  }

  if (jobId && docType) {
    try {
      await db.collection('companies').doc(companyId)
        .collection('emailLog').add({
          jobId, docType, to, cc: secondEmail(cc, to), subject,
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          sentBy: sentBy || '',
          status: 'sent',
          via: 'gmail', // distinguishes these from historical SendGrid-sent log entries
        });
    } catch (e) {}
  }

  return { success: true };
}

exports.sendJobspanEmail = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'] }).https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  }

  const { to, cc, toName, subject, bodyHtml, bodyText, replyTo, docType, jobId } = data;
  if (!to || !subject || (!bodyHtml && !bodyText)) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing required email fields.');
  }

  const companyId = context.auth.token.companyId;
  if (!companyId) {
    throw new functions.https.HttpsError('permission-denied', 'No company association found.');
  }

  try {
    await sendBrandedEmail(companyId, { to, cc, toName, subject, bodyHtml, bodyText, replyTo, docType, jobId, sentBy: context.auth.token.email || '' });
  } catch (e) {
    console.error('sendJobspanEmail failed', e.message);
    throw new functions.https.HttpsError('internal', e.message);
  }
  return { success: true, message: `Email sent to ${to}` };
});

// ════════════════════════════════════════════════════
// ── dailyKpiRefresh ──────────────────────────────────
// Runs every day at 6am CT, pulls MTD financials from QBO,
// writes to companies/{companyId}/kpiCache/mtd so the dashboard
// can read instantly without live API calls on page load.
// ════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════
// SCOPEWALK PHASE 2 — transcribe the walk-through audio, then have Claude
// read the transcript and draft a scope of work matched against the real
// catalog. Never invents prices: only attaches unitCost/unitPrice that
// already exist in CATALOG_DATA for a matched item. Anything the model
// can't confidently match is left unmatched for manual review, not guessed.
// ═══════════════════════════════════════════════════════════════════════
exports.processScopeWalk = functions
  .runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 540, memory: '1GB' })
  .firestore.document('companies/{companyId}/walkCaptures/{walkId}')
  .onCreate(async (snap, context) => {
    const { companyId, walkId } = context.params;
    const db = admin.firestore();
    const docRef = snap.ref;
    const data = snap.data();

    try {
      // ── Step 1: Transcribe the audio with Google Cloud Speech-to-Text ──
      const speech = require('@google-cloud/speech');
      const speechClient = new speech.SpeechClient();
      const bucket = admin.storage().bucket();
      const [audioBuffer] = await bucket.file(data.audioPath).download();

      const [operation] = await speechClient.longRunningRecognize({
        audio: { content: audioBuffer.toString('base64') },
        config: {
          encoding: 'WEBM_OPUS',
          sampleRateHertz: 48000,
          languageCode: 'en-US',
          enableAutomaticPunctuation: true,
          model: 'default',
        },
      });
      const [response] = await operation.promise();
      const transcript = (response.results || [])
        .map(r => r.alternatives[0].transcript)
        .join(' ')
        .trim();

      if (!transcript) {
        await docRef.update({
          status: 'transcribe_failed',
          transcript: '',
          transcribeError: 'No speech detected in audio.',
        });
        return;
      }

      await docRef.update({ transcript, status: 'transcribed' });

      // ── Step 2: Build a condensed catalog reference (names + trades only, ──
      // ── no prices sent to the model — prices get attached below from the ──
      // ── real catalog after matching, never from what Claude returns).    ──
      const jobSnap = await db.collection('companies').doc(companyId)
        .collection('jobs').doc(data.jobId).get();
      const job = jobSnap.exists ? jobSnap.data() : {};

      // CATALOG_DATA lives in the front-end bundle, not in Firestore, so a
      // condensed copy is kept here for matching. This mirrors kytrac-app.js
      // and must be regenerated (see scripts/sync-catalog-names.js) whenever
      // the catalog changes trade codes or item names.
      const catalogNamesByTrade = require('./scopewalk-catalog-names.json');

      const catalogRefText = Object.entries(catalogNamesByTrade)
        .map(([trade, names]) => `${trade}:\n` + names.map(n => `  - ${n}`).join('\n'))
        .join('\n\n');

      const prompt = `You are helping a residential contractor turn a spoken property walk-through into a draft scope of work.

Below is a transcript of what the contractor said out loud while walking the property, noting what work is needed room by room.

TRANSCRIPT:
"""
${transcript}
"""

Extract each distinct scope item mentioned (e.g. "replace the kitchen faucet", "patch drywall in the hallway ceiling", "paint the master bedroom two coats"). For each item, try to match it to the closest item name in the catalog reference below. Only match when you are genuinely confident it's the same item — if nothing in the catalog is a good fit, set matchedCatalogName to null rather than guessing at a loose match.

CATALOG REFERENCE (trade code, then item names under it):
${catalogRefText}

Respond with ONLY a JSON array, no other text, no markdown fences. Each element:
{
  "spokenItem": "<what the contractor said, in your own words>",
  "room": "<room mentioned, or null>",
  "matchedCatalogName": "<exact catalog item name, or null>",
  "trade": "<trade code the match belongs to, or null>",
  "estimatedQty": <number, or null if not mentioned>,
  "unit": "<unit, or null>",
  "confidence": "high" | "medium" | "low"
}`;

      const anthropicResp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 4000,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const anthropicJson = await anthropicResp.json();
      if (!anthropicResp.ok) {
        throw new Error('Anthropic API error: ' + JSON.stringify(anthropicJson));
      }
      const rawText = anthropicJson.content.map(b => b.text || '').join('');
      let scopeItems;
      try {
        scopeItems = JSON.parse(rawText.trim());
      } catch (parseErr) {
        const match = rawText.match(/\[[\s\S]*\]/);
        if (!match) throw new Error('Could not parse model response as JSON: ' + rawText.slice(0, 500));
        scopeItems = JSON.parse(match[0]);
      }

      // ── Step 3: Attach REAL current prices from the live catalog for ──
      // ── every matched item. Never trust a price from the model.      ──
      const catalogFull = require('./scopewalk-catalog-full.json'); // trade -> [{name, materials:{unitCost,unitPrice,unit}, labor:{...}}]
      const draftEstimate = scopeItems.map(item => {
        if (!item.matchedCatalogName || !item.trade) {
          return { ...item, matched: false, unitCost: null, unitPrice: null };
        }
        const tradeItems = catalogFull[item.trade] || [];
        const found = tradeItems.find(ci => ci.name === item.matchedCatalogName);
        if (!found) {
          return { ...item, matched: false, unitCost: null, unitPrice: null };
        }
        return {
          ...item,
          matched: true,
          unitCost: (found.materials && found.materials.unitCost) || null,
          unitPrice: (found.materials && found.materials.unitPrice) || null,
          unit: (found.materials && found.materials.unit) || item.unit || null,
        };
      });

      await docRef.update({
        draftEstimate,
        status: 'estimated',
        estimatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

    } catch (err) {
      console.error('processScopeWalk failed for', walkId, err);
      await docRef.update({
        status: 'processing_failed',
        processingError: String(err.message || err),
      }).catch(() => {});
    }
  });

exports.dailyKpiRefresh = functions.pubsub
  .schedule('0 11 * * *') // 11am UTC = 6am CT
  .timeZone('America/Chicago')
  .onRun(async () => {
    const db = admin.firestore();

    // Get all companies that have QBO connected
    const companiesSnap = await db.collection('companies').get();

    for (const companyDoc of companiesSnap.docs) {
      const companyId = companyDoc.id;

      // ── QBO-dependent MTD KPI cache — only runs if QBO is connected ──
      try {
        // Load QBO tokens
        const tokenDoc = await db.collection('companies').doc(companyId)
          .collection('quickbooksTokens').doc('main').get();
        if (!tokenDoc.exists) throw new Error('__no_qbo__');

        const tokens = tokenDoc.data();
        const realmId = tokens.realmId;
        if (!realmId || !tokens.accessToken) throw new Error('__no_qbo__');

        const now = new Date();
        const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)
          .toISOString().split('T')[0];
        const today = now.toISOString().split('T')[0];

        // Helper to call QBO API
        const qboGet = async (path) => {
          const res = await fetch(
            `https://quickbooks.api.intuit.com/v3/company/${realmId}/${path}`,
            { headers: {
              'Authorization': `Bearer ${tokens.accessToken}`,
              'Accept': 'application/json'
            }}
          );
          if (!res.ok) throw new Error('QBO API error: ' + res.status);
          return res.json();
        };

        // Collected MTD — sum of payments received
        let collectedMTD = 0;
        try {
          const paymentsQuery = `SELECT * FROM Payment WHERE TxnDate >= '${firstOfMonth}' AND TxnDate <= '${today}' MAXRESULTS 1000`;
          const paymentsRes = await qboGet(`query?query=${encodeURIComponent(paymentsQuery)}`);
          const payments = paymentsRes?.QueryResponse?.Payment || [];
          collectedMTD = payments.reduce((s, p) => s + (p.TotalAmt || 0), 0);
        } catch(e) { console.warn('QBO payments query failed:', e.message); }

        // Spent MTD — sum of bills paid + expenses
        let spentMTD = 0;
        try {
          const billsQuery = `SELECT * FROM Bill WHERE TxnDate >= '${firstOfMonth}' AND TxnDate <= '${today}' MAXRESULTS 1000`;
          const billsRes = await qboGet(`query?query=${encodeURIComponent(billsQuery)}`);
          const bills = billsRes?.QueryResponse?.Bill || [];
          spentMTD += bills.reduce((s, b) => s + (b.TotalAmt || 0), 0);
        } catch(e) { console.warn('QBO bills query failed:', e.message); }

        try {
          const expQuery = `SELECT * FROM Purchase WHERE TxnDate >= '${firstOfMonth}' AND TxnDate <= '${today}' MAXRESULTS 1000`;
          const expRes = await qboGet(`query?query=${encodeURIComponent(expQuery)}`);
          const expenses = expRes?.QueryResponse?.Purchase || [];
          spentMTD += expenses.reduce((s, e) => s + (e.TotalAmt || 0), 0);
        } catch(e) { console.warn('QBO expenses query failed:', e.message); }

        // Write to Firestore cache
        await db.collection('companies').doc(companyId)
          .collection('kpiCache').doc('mtd').set({
            collectedMTD: Math.round(collectedMTD * 100) / 100,
            spentMTD: Math.round(spentMTD * 100) / 100,
            netMTD: Math.round((collectedMTD - spentMTD) * 100) / 100,
            refreshedAt: admin.firestore.FieldValue.serverTimestamp(),
            periodStart: firstOfMonth,
            periodEnd: today,
          });

        console.log(`KPI refresh complete for ${companyId}: collected=$${collectedMTD} spent=$${spentMTD}`);

      } catch(e) {
        if (e.message !== '__no_qbo__') console.error(`KPI refresh failed for ${companyId}:`, e.message);
      }

      // ── SLA Trigger System — runs for every company regardless of
      // QBO connection status (SLAs are based on job/invoice/CO data
      // already in Firestore, not QBO). ──────────────────────────────
      try {
        // TODO_HATS_V1: no automatic to-dos on Sunday (Sabbath).
        const _ctDay = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' })).getDay();
        if (_ctDay !== 0) await runSLATriggers(db, companyId);
      } catch(e) {
        console.error(`SLA triggers failed for ${companyId}:`, e.message);
      }

      // ── Weekly Pulse trend — diff today's snapshot (written
      // client-side into pulseHistory whenever PlannerXD syncs) against
      // 7 days ago, merge the delta into plannerxd_pulse_sync so
      // PlannerXD can show trend arrows instead of just raw counts. ──
      try {
        await computePulseTrend(db, companyId);
      } catch(e) {
        console.error(`Pulse trend failed for ${companyId}:`, e.message);
      }
    }
    return null;
  });

// ── Weekly Pulse trend helper ────────────────────────────────────────────
async function computePulseTrend(db, companyId) {
  const todayStr = new Date().toISOString().split('T')[0];
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const [todayDoc, weekAgoDoc, settDoc] = await Promise.all([
    db.collection('companies').doc(companyId).collection('pulseHistory').doc(todayStr).get(),
    db.collection('companies').doc(companyId).collection('pulseHistory').doc(weekAgo).get(),
    db.collection('companies').doc(companyId).collection('settings').doc('company').get()
  ]);

  if (!todayDoc.exists || !weekAgoDoc.exists) return; // not enough history yet
  const ownerUid = settDoc.exists ? settDoc.data().ownerUid : null;
  if (!ownerUid) return;

  const t = todayDoc.data();
  const w = weekAgoDoc.data();
  const delta = (key) => (typeof t[key] === 'number' && typeof w[key] === 'number') ? t[key] - w[key] : null;

  await db.collection('plannerxd_pulse_sync').doc(ownerUid).set({
    trend: {
      activeJobs: delta('activeJobs'),
      outstandingInvoices: delta('outstandingInvoices'),
      unprocessedCOs: delta('unprocessedCOs'),
      comparedTo: weekAgo
    }
  }, { merge: true });
}

// ── SLA Trigger Helper ──────────────────────────────────────────────────
async function runSLATriggers(db, companyId) {
  const today = new Date();
  const todayStr = today.toISOString().split('T')[0];

  const jobsSnap = await db.collection('companies').doc(companyId)
    .collection('jobs').get();

  const teamSnap = await db.collection('companies').doc(companyId)
    .collection('team').get();
  const owners = teamSnap.docs
    .filter(d => ['Owner', 'Full Access'].includes(d.data().role))
    .map(d => ({ email: d.data().email, name: d.data().name || d.data().email }));

  // NOTIFY_ROUTING_V1: both partners stay Owner, but SLA to-dos route by
  // seat (settings/notifyRouting = { sales, ops } emails, set in
  // Settings > Who Gets Alerts). Sales = estimate follow-ups; everything
  // else = ops. Unset or unknown email = old behavior (every Owner).
  // TODO_HATS_V1: every automatic to-do is tagged with a hat (pm, owner,
  // sales, super, office) and goes to the one person wearing that hat in
  // Settings > Who Gets Alerts. Falls back to the old sales/ops seats.
  let salesOwners = owners, opsOwners = owners, pmOwners = owners, ownerOwners = owners, officeOwners = owners;
  try {
    const rd = await db.collection('companies').doc(companyId)
      .collection('settings').doc('notifyRouting').get();
    if (rd.exists) {
      const r = rd.data() || {};
      const pick = em => {
        if (!em) return null;
        const m = teamSnap.docs.map(d => d.data()).find(x => (x.email || '').toLowerCase() === String(em).toLowerCase());
        return [{ email: em, name: (m && m.name) || em }];
      };
      salesOwners = pick(r.sales) || owners;
      opsOwners = pick(r.ops) || owners;
      pmOwners = pick(r.pm || r.ops) || owners;
      ownerOwners = pick(r.owner || r.ops) || owners;
      officeOwners = pick(r.office) || pmOwners;
    }
  } catch (e) { console.warn('notifyRouting read failed:', e.message); }
  const hatOf = list => list === salesOwners ? 'sales' : list === officeOwners ? 'office' : list === ownerOwners ? 'owner' : 'pm';

  // PlannerXD ownerUid — same lookup the client-side pulse/notification
  // bridges use. If it's not set, we just skip the PlannerXD push and
  // still create the JOBSMETRIX todo as before — this is additive,
  // never a dependency for the existing SLA todo system.
  let plannerxdOwnerUid = null;
  try {
    const settDoc = await db.collection('companies').doc(companyId)
      .collection('settings').doc('company').get();
    plannerxdOwnerUid = settDoc.exists ? (settDoc.data().ownerUid || null) : null;
  } catch(e) {}

  const todosRef = db.collection('companies').doc(companyId).collection('todos');

  const daysSince = (val) => {
    if (!val) return null;
    let d;
    if (typeof val === 'string') d = new Date(val);
    else if (val && val.toDate) d = val.toDate();
    else return null;
    if (isNaN(d)) return null;
    return Math.floor((today - d) / (1000 * 60 * 60 * 24));
  };

  const slaExists = async (slaKey) => {
    const existing = await todosRef
      .where('slaKey', '==', slaKey)
      .where('done', '==', false)
      .limit(1).get();
    return !existing.empty;
  };

  // Pushes a warning into PlannerXD (via the same plannerxd_notifications
  // bridge the proposal-signed event already uses). Note: the PlannerXD
  // side currently turns every item in this collection into a "Do First"
  // task, not a separate blockers list — which is actually the right
  // landing spot for these, since Do First is already the "needs your
  // hand today" quadrant. Only called for priority:'high' items so that
  // quadrant stays short and trustworthy instead of a mirror of every
  // SLA nudge JOBSMETRIX tracks internally.
  const pushToPlannerXD = async (title, jobId) => {
    if (!plannerxdOwnerUid) return;
    try {
      await db.collection('plannerxd_notifications').doc(plannerxdOwnerUid)
        .collection('items').add({
          type: 'sla_alert',
          title,
          body: '',
          jobId: jobId || null,
          companyId,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          createdMs: Date.now(),
          read: false
        });
    } catch(e) { console.warn('PlannerXD push failed:', e.message); }
  };

  const createTodo = async (jobId, jobName, text, priority, assignees, slaKey, hat, extra) => {
    if (await slaExists(slaKey)) return;
    await todosRef.add({
      ...(extra || {}),
      text,
      jobId,
      jobName,
      priority,
      assignees,
      assignee: (assignees && assignees[0] && assignees[0].email) || '',
      assigneeName: (assignees && assignees[0] && assignees[0].name) || '',
      hat: hat || hatOf(assignees),
      slaKey,
      slaDate: todayStr,
      source: 'sla',
      done: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`SLA todo: [${priority}] ${text}`);
    if (priority === 'high') await pushToPlannerXD(text, jobId);
  };

  let unprocessedCOCount = 0;
  let outstandingInvoiceTotal = 0;

  for (const jobDoc of jobsSnap.docs) {
    const job = jobDoc.data();
    const jobId = jobDoc.id;
    const _street = String(job.address || '').split(',')[0].trim();
    const jobName = [job.jobNumber || '', _street].filter(Boolean).join(' \u00b7 ') || job.name || jobId;
    const status = job.status || '';

    if (job.archived) continue;
    if (['Closed Completed', 'Closed Lost'].includes(status)) continue;

    // NEEDS_ESTIMATE_V1 (Travis 12/20/26): a verbal yes needs its estimate
    // started, then the proposal emailed. A fresh to-do every 48 hours until
    // the job moves on (starting the estimate moves it to Building Estimate;
    // emailing the proposal moves it to Submitted). The older reminder for the
    // same job is closed when a new one is made or the job moves on.
    const nagGroups = [
      { status: 'Needs Estimate', group: `${jobId}_needs_est`, priority: 'med',
        text: d => `Start the estimate: ${jobName} said yes ${d} days ago` },
      { status: 'Building Estimate', group: `${jobId}_build_est`, priority: 'high',
        text: d => `🚨 Finish and email the proposal: ${jobName} (estimate started ${d} days ago)` },
    ];
    for (const g of nagGroups) {
      const days = status === g.status ? daysSince(job.statusDate) : null;
      const win = days !== null && days >= 2 ? Math.floor(days / 2) : null;
      const key = win !== null ? `${g.group}_w${win}` : null;
      try {
        const open = await todosRef.where('slaGroup', '==', g.group).where('done', '==', false).get();
        for (const d of open.docs) {
          if (d.data().slaKey !== key) await d.ref.update({ done: true, autoClosed: true, completedAt: admin.firestore.FieldValue.serverTimestamp(), completedBy: 'JOBSMETRIX (auto)' });
        }
      } catch (e) { console.warn('nag cleanup', e.message); }
      if (key) await createTodo(jobId, jobName, g.text(days), g.priority, salesOwners, key, 'sales', { slaGroup: g.group, urgent: g.priority === 'high' });
    }

    // Estimate SLA
    if (status === 'Submitted') {
      const days = daysSince(job.statusDate || job.submittedAt);
      if (days === null) continue;
      if (days >= 7) {
        await createTodo(jobId, jobName,
          `Estimate at risk of going cold — ${jobName} (${days} days)`,
          'high', salesOwners, `${jobId}_estimate_cold`, 'sales');
      } else if (days >= 3) {
        await createTodo(jobId, jobName,
          `Follow up on ${jobName} estimate — sent ${days} days ago`,
          'med', salesOwners, `${jobId}_estimate_followup`, 'sales');
      }
    }

    // Scheduling SLA
    if (['To Be Scheduled', 'Permitting'].includes(status)) {
      const days = daysSince(job.statusDate || job.approvedAt);
      if (days === null) continue;
      if (days >= 10) {
        await createTodo(jobId, jobName,
          `URGENT: ${jobName} still unscheduled after ${days} days`,
          'high', pmOwners, `${jobId}_schedule_escalation`, 'pm');
      } else if (days >= 5) {
        await createTodo(jobId, jobName,
          `Schedule crew for ${jobName} — ${days} days since approval`,
          'med', pmOwners, `${jobId}_schedule_crew`, 'pm');
      }
    }

    // Inspection SLA
    if (status === 'Inspection Pending') {
      const days = daysSince(job.statusDate || job.inspectionDate);
      if (days === null) continue;
      if (days >= 5) {
        await createTodo(jobId, jobName,
          `URGENT: Inspection pending ${days} days on ${jobName}`,
          'high', pmOwners, `${jobId}_inspection_escalation`, 'pm');
      } else if (days >= 2) {
        await createTodo(jobId, jobName,
          `Follow up on inspection for ${jobName} — ${days} days pending`,
          'med', pmOwners, `${jobId}_inspection_followup`, 'pm');
      }
    }

    // Invoice SLA
    if (status === 'Complete') {
      const days = daysSince(job.completedAt || job.statusDate);
      if (days === null) continue;
      if (days >= 45) {
        await createTodo(jobId, jobName,
          `Invoice 15 days past due — ${jobName} (${days} days since completion)`,
          'high', officeOwners, `${jobId}_invoice_pastdue15`, 'office');
      } else if (days >= 30) {
        await createTodo(jobId, jobName,
          `Invoice overdue — ${jobName} (${days} days since completion)`,
          'high', officeOwners, `${jobId}_invoice_overdue`, 'office');
      } else if (days >= 25) {
        await createTodo(jobId, jobName,
          `Invoice due in 5 days — ${jobName}`,
          'med', officeOwners, `${jobId}_invoice_due5`, 'office');
      }
    }

    // No daily log 2+ days on an active job — mirrors the 🟡 flag
    // already shown on the JOBSMETRIX home dashboard's Active Jobs
    // table, just surfaced proactively instead of only-if-you-look.
    if (!['Closed Completed', 'Closed Lost', 'Submitted', 'Awaiting Deposit', 'To Be Scheduled', 'Permitting'].includes(status)) {
      const logDays = daysSince(job.lastLogDate);
      if (false && logDays !== null && logDays >= 3) { // TODO_HATS_V1: replaced by the next-morning daily log check
        await createTodo(jobId, jobName,
          `No daily log on ${jobName} in ${logDays} days`,
          'high', opsOwners, `${jobId}_no_log_${todayStr}`);
      }
    }

    // Tally for company-wide checks below
    (job.invoices || []).forEach(inv => {
      if (inv.status !== 'Paid') outstandingInvoiceTotal += (inv.total || 0) - (inv.amtPaid || 0);
    });
  }

  // Unprocessed change orders, company-wide — reuses the same
  // "3+ is red" threshold the dashboard tile already uses.
  try {
    const coPromises = jobsSnap.docs.map(jobDoc =>
      db.collection('companies').doc(companyId).collection('jobs').doc(jobDoc.id)
        .collection('changeorders').get()
        .then(s => s.forEach(d => {
          const st = (d.data().status || '').toLowerCase();
          if (!['approved','declined','rejected','paid','invoiced'].includes(st)) unprocessedCOCount++;
        })).catch(() => {})
    );
    await Promise.all(coPromises);
    if (unprocessedCOCount >= 3) {
      await createTodo(companyId, 'Company-wide',
        `${unprocessedCOCount} change orders awaiting your review`,
        'high', pmOwners, `${companyId}_unprocessed_cos`, 'pm');
    }
  } catch(e) {}

  // Outstanding invoices total, company-wide — reuses the same
  // "$10k+ is red" threshold the dashboard tile already uses.
  if (outstandingInvoiceTotal >= 10000) {
    await createTodo(companyId, 'Company-wide',
      `Outstanding invoices total $${Math.round(outstandingInvoiceTotal).toLocaleString()} — above your $10k threshold`,
      'high', ownerOwners, `${companyId}_outstanding_threshold`, 'owner');
  }

  // TODO_HATS_V1 #11: each unpaid invoice 7+ days past its due date -> Office.
  try {
    const cut = new Date(today.getTime() - 7 * 86400000).toISOString().split('T')[0];
    for (const jobDoc of jobsSnap.docs) {
      const job = jobDoc.data();
      if (job.archived || job.status === 'Closed Lost') continue;
      const _st = String(job.address || '').split(',')[0].trim();
      const label = [job.jobNumber || '', _st].filter(Boolean).join(' \u00b7 ') || job.name || jobDoc.id;
      const invs = await jobDoc.ref.collection('invoices').get();
      for (const d of invs.docs) {
        const inv = d.data();
        const st = String(inv.status || '').toLowerCase();
        if (!inv.dueDate || ['paid', 'draft', 'void', 'voided', 'cancelled'].includes(st)) continue;
        if (inv.dueDate > cut) continue;
        const owed = (Number(inv.total) || 0) - (Number(inv.amtPaid) || 0);
        if (owed <= 0.5) continue;
        await createTodo(jobDoc.id, label,
          `Call ${job.client || 'the customer'} about invoice ${inv.number || ''} — $${owed.toLocaleString(undefined, { maximumFractionDigits: 2 })} past due since ${inv.dueDate} — ${label}`,
          'high', officeOwners, `${d.id}_inv_pastdue7`, 'office');
      }
    }
  } catch (e) { console.warn('past-due invoice check failed:', e.message); }

  // TODO_HATS_V1 #13: yesterday's work day (Saturday when today is Monday):
  // someone clocked in on a job but no crew Daily Log was saved -> Office.
  try {
    const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const back = ct.getDay() === 1 ? 2 : 1;
    const y = new Date(ct.getTime() - back * 86400000);
    const yStr = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
    const te = await db.collection('companies').doc(companyId).collection('timeentries').where('date', '==', yStr).get();
    const jobIds = [...new Set(te.docs.map(d => d.data().jobId).filter(id => id && id !== '__office__'))];
    for (const jid of jobIds) {
      const jref = db.collection('companies').doc(companyId).collection('jobs').doc(jid);
      const logs = await jref.collection('logs').where('date', '==', yStr).get();
      if (logs.docs.some(d => !d.data().type)) continue;
      const jd = (await jref.get()).data() || {};
      const _st = String(jd.address || '').split(',')[0].trim();
      const label = [jd.jobNumber || '', _st].filter(Boolean).join(' \u00b7 ') || jd.name || jid;
      await createTodo(jid, label,
        `Daily log missing for ${yStr} — ${label}. Call the team lead and get it entered.`,
        'high', officeOwners, `${jid}_nolog_${yStr}`, 'office');
    }
  } catch (e) { console.warn('missing daily log check failed:', e.message); }

  console.log(`SLA triggers complete for ${companyId}`);
}
// deploy trigger: testing Secret Manager permission fix 2026-09-17T16:37:25Z

// ═══════════════════════════════════════════════════════════
// Added 2026-09-23: KYTLEAD conversion, Stripe entitlements (dormant
// until Stripe Products/Prices are configured and PRICE_TO_MODULE /
// SUITE_PRICE_ID below are filled in with real IDs)
// ═══════════════════════════════════════════════════════════
// ============================================================================
// KYTLEAD -> JOBSMETRIX — lead conversion Cloud Function
//
// INTEGRATION NOTES:
//   1. Paste into functions/index.js alongside sendDailyDigest and your
//      existing functions. Assumes admin.initializeApp() already ran once.
//   2. This is a Firestore-triggered function (onUpdate), not a scheduled
//      one -- it fires the instant a lead's `stage` field flips to 'signed',
//      wherever that write comes from (PlannerXD's pipeline UI, a Zapier
//      hook, manual Firestore edit, doesn't matter).
//   3. Idempotent by design: if convertedJobId is already set, it bails
//      immediately, so a duplicate trigger or a retried write can't create
//      two jobs from the same lead.
//   4. Confirm the jobs/{jobId} field names below (client, email, phone,
//      address, status, source) match your actual JOBSMETRIX job schema --
//      I'm inferring these from the fields kytrac-app.js reads elsewhere
//      (job.email, job.client, job.name), but I don't have the job-creation
//      code itself in this session to verify field-for-field.
// ============================================================================


exports.convertLeadToJob = functions.firestore
  .document('companies/{companyId}/leads/{leadId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after = change.after.data();
    const { companyId, leadId } = context.params;

    // Only act on the exact moment a lead flips into 'signed'.
    if (before.stage === 'signed' || after.stage !== 'signed') return null;

    // Idempotency guard -- never create a second job for the same lead.
    if (after.convertedJobId) {
      console.warn('convertLeadToJob: lead already converted, skipping', leadId);
      return null;
    }

    const db = admin.firestore();
    const jobRef = db.collection('companies').doc(companyId)
      .collection('jobs').doc();

    const jobData = {
      client: after.name || '',
      email: after.email || '',
      phone: after.phone || '',
      address: after.address || '',
      companyId,
      status: 'active',
      source: after.source || 'unknown',
      convertedFromLeadId: leadId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      createdMs: Date.now(),
    };

    // Write the new job and stamp the lead with convertedJobId in one
    // atomic batch -- either both happen or neither does.
    const batch = db.batch();
    batch.set(jobRef, jobData);
    batch.update(change.after.ref, {
      convertedJobId: jobRef.id,
      convertedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await batch.commit();
    console.log(`convertLeadToJob: lead ${leadId} -> job ${jobRef.id}`);
    return null;
  });

// ============================================================================
// ENTITLEMENTS — Stripe webhook
//
// INTEGRATION NOTES:
//   1. npm install stripe (in functions/)
//   2. Fill in PRICE_TO_MODULE and SUITE_PRICE_ID below with your real Stripe
//      Price IDs once each Product/Price is created in the Stripe Dashboard
//      (one Price per module: jobsmetrix, kytlead, kytalyst, kytfolio,
//      kytvault, kytcrew -- plus one Price for the Suite bundle).
//   3. Assumes companies/{companyId} has a `stripeCustomerId` field already
//      set (from whatever checkout flow creates the Stripe customer) --
//      I don't have that checkout code in this session, so if customerId
//      isn't already being stored there, that's the other half of this
//      that needs building alongside the webhook.
//   4. Register this endpoint's URL in the Stripe Dashboard (Webhooks) for:
//      checkout.session.completed, customer.subscription.updated,
//      customer.subscription.deleted -- and set STRIPE_WEBHOOK_SECRET.
//   5. Deploy: firebase deploy --only functions:stripeWebhook
//
// DATA MODEL THIS WRITES:
//   companies/{companyId}/entitlements/modules  (single doc)
//     suiteActive        : boolean -- true if the bundle subscription is active
//     suiteSubscriptionId: string
//     jobsmetrix: { active: bool, subscriptionId: string, plan: string }
//     kytlead:    { active: bool, subscriptionId: string, plan: string }
//     kytalyst:   { active: bool, subscriptionId: string, plan: string }
//     ... one key per module
//
//   Read-side check anywhere in the app (not a Cloud Function, just a
//   Firestore read + this one line of logic):
//     const hasAccess = doc.suiteActive || doc[module]?.active === true;
// ============================================================================

const Stripe = require('stripe');

// Lazy singleton, NOT instantiated at module load -- the Stripe SDK's
// constructor throws synchronously if the API key isn't a valid string.
// Doing `Stripe(process.env.STRIPE_SECRET_KEY)` at the top level crashed
// the ENTIRE functions deploy (not just this function) the moment
// STRIPE_SECRET_KEY was unset, since Firebase has to load this whole file
// to discover its exports before anything runs. Lazy init means an unset
// key only breaks this one function, on an actual invocation, not
// every function in the file at deploy time.
let _stripeClient = null;
function getStripe() {
  if (!_stripeClient) _stripeClient = Stripe(process.env.STRIPE_SECRET_KEY);
  return _stripeClient;
}
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

// TODO: fill in with real Stripe Price IDs from the Dashboard.
const PRICE_TO_MODULE = {
  'price_TODO_jobsmetrix': 'jobsmetrix',
  'price_TODO_kytlead': 'kytlead',
  'price_TODO_kytalyst': 'kytalyst',
  'price_TODO_kytfolio': 'kytfolio',
  'price_TODO_kytvault': 'kytvault',
  'price_TODO_kytcrew': 'kytcrew',
};
const SUITE_PRICE_ID = 'price_TODO_suite';

exports.kytverseEntitlementsWebhook = functions.https.onRequest(async (req, res) => {
  let event;
  try {
    event = getStripe().webhooks.constructEvent(req.rawBody, req.headers['stripe-signature'], WEBHOOK_SECRET);
  } catch (err) {
    console.error('stripeWebhook: signature verification failed', err.message);
    res.status(400).send(`Webhook Error: ${err.message}`);
    return;
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const subscription = await getStripe().subscriptions.retrieve(session.subscription);
        await applySubscriptionState(subscription, true);
        break;
      }
      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        const active = ['active', 'trialing'].includes(subscription.status);
        await applySubscriptionState(subscription, active);
        break;
      }
      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        await applySubscriptionState(subscription, false);
        break;
      }
      default:
        // Ignore anything else -- invoices, payment intents, etc. aren't
        // this function's concern.
        break;
    }
    res.json({ received: true });
  } catch (err) {
    console.error('stripeWebhook: handler error', err);
    // 500 tells Stripe to retry -- correct behavior for a transient failure
    // (Firestore write hiccup, etc.) rather than silently dropping the event.
    res.status(500).send('Internal error');
  }
});

async function applySubscriptionState(subscription, active) {
  const companyId = subscription.metadata?.companyId;
  if (!companyId) {
    console.warn('applySubscriptionState: subscription has no companyId metadata', subscription.id);
    return;
  }

  const priceId = subscription.items.data[0]?.price?.id;
  const db = admin.firestore();
  const ref = db.collection('companies').doc(companyId)
    .collection('entitlements').doc('modules');

  if (priceId === SUITE_PRICE_ID) {
    await ref.set({
      suiteActive: active,
      suiteSubscriptionId: active ? subscription.id : admin.firestore.FieldValue.delete(),
    }, { merge: true });
    console.log(`entitlements: company ${companyId} suite -> ${active}`);
    return;
  }

  const module = PRICE_TO_MODULE[priceId];
  if (!module) {
    console.warn('applySubscriptionState: unrecognized price ID', priceId);
    return;
  }

  await ref.set({
    [module]: {
      active,
      subscriptionId: active ? subscription.id : admin.firestore.FieldValue.delete(),
      plan: subscription.items.data[0]?.price?.nickname || 'standard',
    },
  }, { merge: true });
  console.log(`entitlements: company ${companyId} ${module} -> ${active}`);
}
// Retest trigger: IAM roles (Artifact Registry Administrator, Service Account User) granted 2026-09-23 7:23pm
// GMAIL_SERVICE_ACCOUNT_KEY secret added 2026-09-23 -- retest trigger
// Fixed .env quoting for JSON secret 2026-09-23
// Retest: GMAIL_SERVICE_ACCOUNT_KEY created in Secret Manager 2026-09-23
// Retest: appspot runtime SA granted Secret Accessor on GMAIL_SERVICE_ACCOUNT_KEY 2026-09-23
// Retest: firebase-adminsdk-fbsvc granted Secret Manager Admin 2026-09-23
// Retest: added --force to deploy args 2026-09-23

// ============================================================================
// JOBSMETRIX <-> GOOGLE CHAT — two-way message sync
// (corrected to the real path: companies/{companyId}/jobs/{jobId}/messages,
// matching sendMessageNotificationSms above -- earlier draft had this wrong)
//
// DATA MODEL ADDITIONS:
//   companies/{companyId}/jobs/{jobId}
//     chatSpaceId  : string -- set once, first message that needs to sync
//   companies/{companyId}/chatSpaceMap/{spaceId}
//     jobId        : string -- reverse lookup for inbound Chat events
//   .../messages/{msgId} gets: syncedToChat (bool), fromChat (bool)
// ============================================================================

const CHAT_SCOPES = [
  'https://www.googleapis.com/auth/chat.bot',
  'https://www.googleapis.com/auth/chat.app.spaces', // needed to auto-create spaces; app-auth only, no domain-wide delegation
];

async function getChatClient() {
  const key = JSON.parse(process.env.CHAT_SERVICE_ACCOUNT_KEY);
  // App authentication (the app acting as itself), NOT domain-wide
  // delegation -- chat.app.spaces explicitly doesn't support user
  // impersonation. The earlier "unauthorized_client" error came from
  // wrongly adding a subject/impersonation target; removed.
  const auth = new google.auth.GoogleAuth({ credentials: key, scopes: CHAT_SCOPES });
  const client = await auth.getClient();
  return google.chat({ version: 'v1', auth: client });
}

async function getOrCreateSpaceForJob(chat, db, companyId, jobId, job) {
  if (job.chatSpaceId) return job.chatSpaceId;

  const teamDoc = await db.collection('companies').doc(companyId)
    .collection('settings').doc('team').get();
  const members = extractChatTeamMembers(teamDoc.exists ? teamDoc.data() : {});
  const memberEmails = Object.values(members).map(m => m.email).filter(Boolean);

  const space = await chat.spaces.setup({
    requestBody: {
      space: {
        displayName: `Job — ${job.name || job.jobNumber || jobId}`,
        spaceType: 'SPACE',
      },
      memberships: memberEmails.map(email => ({
        member: { name: `users/${email}`, type: 'HUMAN' },
      })),
    },
  });

  const spaceId = space.data.name;
  await db.collection('companies').doc(companyId).collection('jobs').doc(jobId)
    .update({ chatSpaceId: spaceId });
  await db.collection('companies').doc(companyId)
    .collection('chatSpaceMap').doc(spaceId.replace('spaces/', ''))
    .set({ jobId });

  return spaceId;
}

// --- OUTBOUND: JOBSMETRIX message -> Google Chat ---
exports.syncMessageToChat = functions.runWith({ secrets: ['CHAT_SERVICE_ACCOUNT_KEY'] }).firestore
  .document('companies/{companyId}/jobs/{jobId}/messages/{msgId}')
  .onCreate(async (snap, context) => {
    const msg = snap.data();
    if (msg.fromChat || msg.syncedToChat) return null;

    const { companyId, jobId } = context.params;
    const db = admin.firestore();
    const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
    const jobDoc = await jobRef.get();
    if (!jobDoc.exists) return null;
    const job = jobDoc.data();

    const chat = await getChatClient();
    const spaceId = await getOrCreateSpaceForJob(chat, db, companyId, jobId, job);

    const visibility = msg.fromCustomer
      ? '👤 Customer'
      : msg.visibleToCustomer
        ? '💬 Team (customer-visible)'
        : '🔒 Team only';

    await chat.spaces.messages.create({
      parent: spaceId,
      requestBody: { text: `*${msg.authorName || 'Someone'}* (${visibility}):\n${msg.text}` },
    });

    await snap.ref.update({ syncedToChat: true });
    return null;
  });

// --- INBOUND: Google Chat message -> JOBSMETRIX ---
exports.syncChatToJob = functions.https.onRequest(async (req, res) => {
  const event = req.body;
  if (event.type !== 'MESSAGE') { res.json({}); return; }

  const spaceId = event.space?.name?.replace('spaces/', '');
  const senderEmail = event.message?.sender?.email || event.user?.email || '';
  const rawText = (event.message?.text || '').trim();
  if (!spaceId || !rawText) { res.json({}); return; }

  const db = admin.firestore();
  const companiesSnap = await db.collection('companies').get();
  let jobId = null, companyId = null;
  for (const companyDoc of companiesSnap.docs) {
    const mapDoc = await companyDoc.ref.collection('chatSpaceMap').doc(spaceId).get();
    if (mapDoc.exists) { jobId = mapDoc.data().jobId; companyId = companyDoc.id; break; }
  }
  if (!jobId) { res.json({ text: "I don't recognize this space as linked to a job." }); return; }

  const customerVisible = rawText.startsWith('>customer');
  const text = customerVisible ? rawText.replace(/^>customer\s*/, '') : rawText;

  await db.collection('companies').doc(companyId).collection('jobs').doc(jobId)
    .collection('messages').add({
      text,
      authorEmail: senderEmail,
      authorName: event.message?.sender?.displayName || senderEmail || 'Team (via Chat)',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      createdMs: Date.now(),
      companyId,
      fromCustomer: false,
      visibleToCustomer: customerVisible,
      fromChat: true,
      notifyTargets: [],
      notifyStatus: 'none',
    });

  res.json({});
});

function extractChatTeamMembers(data) {
  if (!data) return {};
  if (data.members && typeof data.members === 'object') return data.members;
  const out = {};
  Object.keys(data).forEach(k => {
    const v = data[k];
    if (v && typeof v === 'object' && (v.email || v.role)) out[k] = v;
  });
  return out;
}
// Retest: CHAT_SERVICE_ACCOUNT_KEY created + appspot SA granted Secret Accessor 2026-09-23



// ============================================================================
// GoHighLevel (GHL) webhook receiver -- single client integration for JTXD
// Contracting. Maps GHL Contact/Opportunity events into the same
// companies/{companyId}/leads collection KYTLEAD already uses (rules and
// convertLeadToJob already deployed tonight -- this just feeds it a new
// source, no new lead system built).
//
// SETUP REQUIRED on the client's GHL side (they do this, not you):
//   1. In their GHL location: Settings > Integrations > Private Integrations
//      -- create one, scopes: contacts.readonly, opportunities.readonly
//      (this integration doesn't need write access back to GHL yet)
//   2. Automation > Workflows > new workflow, trigger on Contact Created /
//      Contact Updated / Opportunity Stage Changed, action: Webhook, URL:
//      the deployed URL for ghlWebhookReceiver below
//   3. Give you their location ID (find it in GHL under Settings > Business
//      Info) -- set GHL_LOCATION_TO_COMPANY below to map it to your
//      companyId, since this receiver could in principle serve multiple
//      GHL locations later without being rebuilt
//
// Public keys are GHL's own, straight from their webhook docs (Sept 2026) --
// these are not secrets, safe to hardcode, GHL publishes them openly.
// ============================================================================

const GHL_LEGACY_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAokvo/r9tVgcfZ5DysOSC
Frm602qYV0MaAiNnX9O8KxMbiyRKWeL9JpCpVpt4XHIcBOK4u3cLSqJGOLaPuXw6
dO0t6Q/ZVdAV5Phz+ZtzPL16iCGeK9po6D6JHBpbi989mmzMryUnQJezlYJ3DVfB
csedpinheNnyYeFXolrJvcsjDtfAeRx5ByHQmTnSdFUzuAnC9/GepgLT9SM4nCpv
uxmZMxrJt5Rw+VUaQ9B8JSvbMPpez4peKaJPZHBbU3OdeCVx5klVXXZQGNHOs8gF
3kvoV5rTnXV0IknLBXlcKKAQLZcY/Q9rG6Ifi9c+5vqlvHPCUJFT5XUGG5RKgOKU
J062fRtN+rLYZUV+BjafxQauvC8wSWeYja63VSUruvmNj8xkx2zE/Juc+yjLjTXp
IocmaiFeAO6fUtNjDeFVkhf5LNb59vECyrHD2SQIrhgXpO4Q3dVNA5rw576PwTzN
h/AMfHKIjE4xQA1SZuYJmNnmVZLIZBlQAF9Ntd03rfadZ+yDiOXCCs9FkHibELhC
HULgCsnuDJHcrGNd5/Ddm5hxGQ0ASitgHeMZ0kcIOwKDOzOU53lDza6/Y09T7sYJ
PQe7z0cvj7aE4B+Ax1ZoZGPzpJlZtGXCsu9aTEGEnKzmsFqwcSsnw3JB31IGKAyk
T1hhTiaCeIY/OwwwNUY2yvcCAwEAAQ==
-----END PUBLIC KEY-----`;

const GHL_ED25519_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAi2HR1srL4o18O8BRa7gVJY7G7bupbN3H9AwJrHCDiOg=
-----END PUBLIC KEY-----`;

// Map GHL location ID -> your companyId. Fill in once the client gives you
// their location ID (Settings > Business Info in their GHL account).
const GHL_LOCATION_TO_COMPANY = {
  // 'PASTE_THEIR_LOCATION_ID_HERE': 'mtOiSAzppjVbxKdHRJBH',
};

// Best-effort mapping from GHL's custom pipeline stage names to KYTLEAD's
// stage enum. GHL stage names are whatever the client typed into their own
// pipeline builder, not a fixed set -- fill this in once you see their real
// stage names (Opportunities API / their pipeline settings). Unmapped
// stages fall through to 'follow-up' rather than guessing wrong.
const GHL_STAGE_MAP = {
  // 'New Lead': 'new',
  // 'Contacted': 'contacted',
  // 'Appointment Scheduled': 'walkthrough-scheduled',
  // 'Proposal Sent': 'proposal-sent',
  // 'Won': 'signed',
  // 'Lost': 'lost',
};

function verifyGhlLegacy(payload, signature) {
  try {
    const verifier = crypto.createVerify('SHA256');
    verifier.update(payload);
    return verifier.verify(GHL_LEGACY_PUBLIC_KEY, signature, 'base64');
  } catch (e) { return false; }
}

function verifyGhlSignature(payload, signature) {
  try {
    const payloadBuffer = Buffer.from(payload, 'utf8');
    const signatureBuffer = Buffer.from(signature, 'base64');
    return crypto.verify(null, payloadBuffer, GHL_ED25519_PUBLIC_KEY, signatureBuffer);
  } catch (e) { return false; }
}

// ============================================================================
// HIGHLEVEL_V1 (Travis 12/27/26): HighLevel is the texting engine behind the
// Leads tab. Jason stays in JobsMetrix; texts go out from the HighLevel
// business number, replies come back onto the lead and stop its sequence.
// The token lives in companies/{cid}/integrationSecrets/highlevel (no client
// rule = clients can never read it). Public status: settings/highlevel.
// ============================================================================
const GHL_API = 'https://services.leadconnectorhq.com';
async function ghlCfg(companyId) {
  const d = await admin.firestore().collection('companies').doc(companyId).collection('integrationSecrets').doc('highlevel').get();
  const x = d.exists ? d.data() : null;
  return x && x.token && x.locationId ? x : null;
}
async function ghlCall(cfg, method, path, body) {
  const r = await fetch(GHL_API + path, { method, headers: { Authorization: 'Bearer ' + cfg.token, Version: '2021-07-28', Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = {}; try { j = t ? JSON.parse(t) : {}; } catch (_) { j = { raw: t }; }
  if (!r.ok) throw new Error('HighLevel ' + r.status + ': ' + String(j.message || j.error || t || '').slice(0, 200));
  return j;
}
async function ghlContactFor(cfg, lead) {
  if (lead.ghlContactId) return lead.ghlContactId;
  const parts = String(lead.name || '').trim().split(/\s+/);
  const phone = kl2Digits(lead.phone);
  const j = await ghlCall(cfg, 'POST', '/contacts/upsert', { locationId: cfg.locationId, firstName: parts[0] || '', lastName: parts.slice(1).join(' '), name: lead.name || '', phone: phone ? '+1' + phone : undefined, email: lead.email || undefined, source: 'JobsMetrix' });
  const id = (j.contact && j.contact.id) || j.id;
  if (!id) throw new Error('HighLevel did not return a contact id.');
  return id;
}
async function ghlSendText(cfg, contactId, message) {
  return ghlCall(cfg, 'POST', '/conversations/messages', { type: 'SMS', contactId, message: String(message).slice(0, 1200) });
}
async function ghlIsMember(companyId, email, ownerOnly) {
  const co = (await admin.firestore().collection('companies').doc(companyId).get()).data() || {};
  const e = String(email || '').toLowerCase();
  if (String(co.ownerEmail || '').toLowerCase() === e) return true;
  if (ownerOnly) {
    const t = await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('team').get();
    const data = t.exists ? t.data() : {}; const members = data.members && typeof data.members === 'object' ? data.members : data;
    return Object.values(members).some(m => m && typeof m === 'object' && String(m.email || '').toLowerCase() === e && (m.role === 'Owner' || m.fullAccessOverride));
  }
  return (co.memberEmails || []).map(x => String(x).toLowerCase()).includes(e);
}
// Owner connects (or disconnects) the HighLevel sub-account. The owner types
// the Private Integration token into JobsMetrix; it never goes into code.
exports.ghlConnect = functions.https.onCall(async (data, context) => {
  const email = context.auth && context.auth.token && context.auth.token.email;
  const companyId = String((data && data.companyId) || '');
  if (!email || !companyId) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  if (!(await ghlIsMember(companyId, email, true))) throw new functions.https.HttpsError('permission-denied', 'Only the company owner can connect HighLevel.');
  const db = admin.firestore(); const co = db.collection('companies').doc(companyId);
  if (data.disconnect) {
    const old = await ghlCfg(companyId).catch(() => null);
    if (old && old.hookKey) await db.collection('ghlHooks').doc(old.hookKey).delete().catch(() => {});
    await co.collection('integrationSecrets').doc('highlevel').delete();
    await co.collection('settings').doc('highlevel').set({ connected: false, disconnectedMs: Date.now(), by: email });
    return { ok: true, connected: false };
  }
  const token = String(data.token || '').trim(), locationId = String(data.locationId || '').trim();
  if (!token || !locationId) throw new functions.https.HttpsError('invalid-argument', 'Enter the Location ID and the Private Integration token.');
  let name = '';
  try { const j = await ghlCall({ token }, 'GET', '/locations/' + encodeURIComponent(locationId)); name = (j.location && j.location.name) || j.name || ''; }
  catch (e) { throw new functions.https.HttpsError('failed-precondition', 'HighLevel did not accept that token and Location ID (' + e.message + '). Check the token has the scopes listed in the steps.'); }
  const old = await ghlCfg(companyId).catch(() => null);
  const hookKey = (old && old.hookKey) || crypto.randomBytes(18).toString('hex');
  await co.collection('integrationSecrets').doc('highlevel').set({ token, locationId, hookKey, connectedMs: Date.now(), by: email });
  await db.collection('ghlHooks').doc(hookKey).set({ companyId });
  const proj = process.env.GCLOUD_PROJECT || 'kytrac-72d91';
  const webhookUrl = `https://us-central1-${proj}.cloudfunctions.net/ghlWebhookReceiver?key=${hookKey}`;
  await co.collection('settings').doc('highlevel').set({ connected: true, locationName: name, locationId, connectedMs: Date.now(), by: email, webhookUrl });
  return { ok: true, connected: true, locationName: name, webhookUrl };
});
// A salesperson texts a lead from the Leads screen; it goes out through HighLevel.
exports.ghlSendLeadText = functions.https.onCall(async (data, context) => {
  const email = context.auth && context.auth.token && context.auth.token.email;
  const companyId = String((data && data.companyId) || ''), leadId = String((data && data.leadId) || '');
  const message = String((data && data.message) || '').trim();
  if (!email || !companyId) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  if (!leadId || !message) throw new functions.https.HttpsError('invalid-argument', 'Write a message first.');
  if (!(await ghlIsMember(companyId, email, false))) throw new functions.https.HttpsError('permission-denied', 'Not on this team.');
  const cfg = await ghlCfg(companyId);
  if (!cfg) throw new functions.https.HttpsError('failed-precondition', 'HighLevel is not connected yet (Leads > Sequences).');
  const ref = admin.firestore().collection('companies').doc(companyId).collection('leads').doc(leadId);
  const snap = await ref.get(); if (!snap.exists) throw new functions.https.HttpsError('not-found', 'Lead not found.');
  const lead = snap.data();
  if (lead.smsOptOut) throw new functions.https.HttpsError('failed-precondition', 'This customer opted out of texts.');
  if (!kl2Digits(lead.phone)) throw new functions.https.HttpsError('failed-precondition', 'This lead has no phone number.');
  try {
    const contactId = await ghlContactFor(cfg, lead);
    await ghlSendText(cfg, contactId, message);
    const patch = { ghlContactId: contactId, lastTouchMs: Date.now(), activity: admin.firestore.FieldValue.arrayUnion({ type: 'text', note: 'Sent: ' + message.slice(0, 300), at: Date.now(), by: String(email).toLowerCase() }) };
    if (lead.stage === 'new') { patch.stage = 'contacted'; patch.stageChangedAt = Date.now(); }
    if (data.clearNextAction && lead.nextAction) patch.nextAction = admin.firestore.FieldValue.delete();
    await ref.update(patch);
    return { ok: true };
  } catch (e) { throw new functions.https.HttpsError('internal', e.message); }
});
// "Customer Replied" workflow in HighLevel posts here (?key=...). Finds the lead,
// logs the reply, stops the sequence, and alerts the lead's owner.
async function ghlInboundReply(req, res) {
  try {
    const db = admin.firestore();
    const hook = await db.collection('ghlHooks').doc(String(req.query.key)).get();
    if (!hook.exists) return res.status(401).json({ error: 'Unknown key' });
    res.status(200).json({ success: true });
    const companyId = hook.data().companyId;
    const b = req.body || {}, cd = b.customData || {};
    const msgObj = b.message && typeof b.message === 'object' ? b.message : null;
    const text = String(cd.message || (msgObj && (msgObj.body || msgObj.message)) || (typeof b.message === 'string' ? b.message : '') || b.body || '').trim();
    const channel = String(cd.channel || (msgObj && msgObj.type) || 'text').toLowerCase();
    const contactId = b.contact_id || b.contactId || (b.contact && b.contact.id) || '';
    const phone = kl2Digits(b.phone || (b.contact && b.contact.phone) || '');
    const email = String(b.email || (b.contact && b.contact.email) || '').toLowerCase();
    const name = String(b.full_name || [b.first_name, b.last_name].filter(Boolean).join(' ') || '').trim();
    const leads = db.collection('companies').doc(companyId).collection('leads');
    let doc = null;
    if (contactId) { const q = await leads.where('ghlContactId', '==', contactId).limit(1).get(); if (!q.empty) doc = q.docs[0]; }
    if (!doc && (phone || email)) {
      const all = await leads.get();
      doc = all.docs.find(d => { const l = d.data(); return !l.isActivityLog && ((phone && kl2Digits(l.phone) === phone) || (email && String(l.email || '').toLowerCase() === email)); }) || null;
    }
    const stop = /^\s*(stop|unsubscribe|cancel|quit|end)\s*$/i.test(text);
    const act = { type: /mail/.test(channel) ? 'email' : 'text', note: (stop ? 'Opted out: ' : 'Replied: ') + (text || '(no text)').slice(0, 500), at: Date.now(), by: 'customer' };
    let lead;
    if (!doc) {
      const ref = await leads.add({ name: name || ('New text from ' + (phone || email || 'unknown')), phone: phone || '', email, source: 'HighLevel', stage: 'new', ghlContactId: contactId || '', companyId, createdMs: Date.now(), createdBy: 'auto', activity: [act], lastReplyMs: Date.now(), nextStep: 'Answer their message', nextDue: kl2DateStr(Date.now()) });
      lead = { id: ref.id, name: name || phone || email, owner: '' };
    } else {
      const l = doc.data(); lead = { id: doc.id, ...l };
      const patch = { activity: admin.firestore.FieldValue.arrayUnion(act), lastReplyMs: Date.now(), nextStep: 'Answer their message', nextDue: kl2DateStr(Date.now()) };
      if (contactId && !l.ghlContactId) patch.ghlContactId = contactId;
      if (l.cadence && l.cadence.status === 'active') { patch['cadence.status'] = 'done'; patch['cadence.stopReason'] = 'Customer replied'; patch['cadence.nextAt'] = admin.firestore.FieldValue.delete(); }
      if (stop) patch.smsOptOut = true;
      await doc.ref.update(patch);
    }
    const co = (await db.collection('companies').doc(companyId).get()).data() || {};
    const to = lead.owner || co.ownerEmail;
    if (to) await kl2Alert(to, (stop ? 'Opted out: ' : 'New reply from ') + (lead.name || 'a lead'), [(lead.name || 'A lead') + (stop ? ' asked to stop texts.' : ' replied:'), text || '(no text)', 'Their follow-up sequence has stopped. Answer them from the lead in JobsMetrix.'], co.name || 'JTXD Contracting', companyId).catch(() => {});
  } catch (e) { console.error('ghlInboundReply failed:', e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }
}

exports.ghlWebhookReceiver = functions.https.onRequest(async (req, res) => {
  // HIGHLEVEL_V1: a HighLevel workflow webhook ("Customer Replied") is not signed,
  // so it carries the company's private hook key in the URL instead.
  if (req.query && req.query.key) return ghlInboundReply(req, res);
  const rawBody = JSON.stringify(req.body);
  const ghlSig = req.headers['x-ghl-signature'];
  const legacySig = req.headers['x-wh-signature'];

  const verified = ghlSig
    ? verifyGhlSignature(rawBody, ghlSig)
    : (legacySig ? verifyGhlLegacy(rawBody, legacySig) : false);

  if (!verified) {
    console.error('ghlWebhookReceiver: signature verification failed');
    res.status(401).json({ error: 'Invalid signature' });
    return;
  }

  // Always ack fast -- GHL retries up to 12x on non-2xx, and we don't want
  // a slow Firestore write to look like a failed delivery.
  res.status(200).json({ success: true });

  try {
    const { type, data, locationId, webhookId } = req.body;
    const companyId = GHL_LOCATION_TO_COMPANY[locationId];
    if (!companyId) {
      console.warn('ghlWebhookReceiver: unmapped GHL location', locationId);
      return;
    }

    const db = admin.firestore();

    // Idempotency: skip if we've already processed this exact webhook.
    const dedupeRef = db.collection('companies').doc(companyId)
      .collection('ghlProcessedWebhooks').doc(webhookId || `${type}-${Date.now()}`);
    const dedupeDoc = await dedupeRef.get();
    if (dedupeDoc.exists) return;
    await dedupeRef.set({ processedAt: admin.firestore.FieldValue.serverTimestamp() });

    if (type === 'ContactCreate' || type === 'ContactUpdate') {
      const ghlContactId = data.id || data.contactId;
      const leadsRef = db.collection('companies').doc(companyId).collection('leads');
      const existing = await leadsRef.where('ghlContactId', '==', ghlContactId).limit(1).get();

      const leadData = {
        name: `${data.firstName || ''} ${data.lastName || ''}`.trim() || data.name || '',
        email: data.email || '',
        phone: data.phone || '',
        address: data.address1 || data.address || '',
        source: 'ghl',
        ghlContactId,
        companyId,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (existing.empty) {
        leadData.stage = 'new';
        leadData.createdAt = admin.firestore.FieldValue.serverTimestamp();
        await leadsRef.add(leadData);
      } else {
        await existing.docs[0].ref.set(leadData, { merge: true });
      }
    } else if (type === 'OpportunityCreate' || type === 'OpportunityStatusUpdate' || type === 'OpportunityStageUpdate') {
      const ghlContactId = data.contactId;
      const rawStage = data.pipelineStageName || data.stageName || '';
      const mappedStage = GHL_STAGE_MAP[rawStage] || 'follow-up';

      const leadsRef = db.collection('companies').doc(companyId).collection('leads');
      const existing = await leadsRef.where('ghlContactId', '==', ghlContactId).limit(1).get();
      if (!existing.empty) {
        await existing.docs[0].ref.set({
          stage: mappedStage,
          ghlRawStage: rawStage, // keep the real GHL stage name visible too, since the mapping above is a best guess until confirmed
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      }
    } else {
      console.log('ghlWebhookReceiver: unhandled event type', type);
    }
  } catch (err) {
    console.error('ghlWebhookReceiver: processing error', err);
    // No re-throw -- response already sent, this is just for Cloud Logging.
  }
});

// Retest: transient 'Failed to list functions' error, retrying 2026-09-28


// ============================================================================
// KYTLEAD_V1 (Travis 10/21/26) — web lead capture + morning follow-up email
// ============================================================================

// Public form endpoint used by jobsmetrix.com/lead-form.html?c=<companyId>
// (shareable link or iframe on the company website). Creates a New Lead,
// assigned to whoever gets Sales alerts (settings/notifyRouting.sales).
exports.kytleadCapture = functions.https.onRequest(async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).send('POST only');
  const b = req.body || {};
  const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  // Honeypot: real people never fill the hidden "website" field.
  if (s(b.website, 200)) return res.status(200).json({ ok: true });
  const companyId = s(b.c, 60);
  const name = s(b.name, 120), phone = s(b.phone, 40);
  if (!companyId || !name || !phone) return res.status(400).json({ error: 'Name and phone are required.' });
  const db = admin.firestore();
  try {
    const co = await db.collection('companies').doc(companyId).get();
    if (!co.exists) return res.status(404).json({ error: 'Unknown company.' });
    // Light abuse guard: max 30 web leads per company per hour.
    const hourAgo = Date.now() - 3600e3;
    const recent = await db.collection('companies').doc(companyId).collection('leads')
      .where('createdMs', '>=', hourAgo).get();
    const webCount = recent.docs.filter(d => d.data().source === 'Website').length;
    if (webCount >= 30) return res.status(429).json({ error: 'Too many requests. Please call us.' });
    let owner = '';
    try {
      const r = await db.collection('companies').doc(companyId).collection('settings').doc('notifyRouting').get();
      owner = r.exists ? (r.data().sales || '') : '';
    } catch (e) {}
    // Next business day (skip Sat/Sun), Central time.
    const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const due = new Date(ct); due.setDate(due.getDate() + 1);
    while (due.getDay() === 0 || due.getDay() === 6) due.setDate(due.getDate() + 1);
    const dueStr = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`;
    const heard = s(b.heard, 40);
    const message = s(b.message, 2000);
    await db.collection('companies').doc(companyId).collection('leads').add({
      companyId, name, phone, email: s(b.email, 160), address: s(b.address, 240),
      type: s(b.type, 40), source: 'Website', heardFrom: heard,
      notes: [message, heard && heard !== 'Website' ? 'Heard about us: ' + heard : ''].filter(Boolean).join('\n'),
      stage: 'new', stageChangedAt: Date.now(), owner,
      nextStep: 'Call within 1 business day', nextDue: dueStr, value: 0,
      createdMs: Date.now(), createdBy: 'web-form', formPage: s(b.page, 300),
      activity: [{ type: 'note', note: 'Web form submitted' + (message ? ': ' + message.slice(0, 200) : ''), at: Date.now(), by: 'web-form' }],
    });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('kytleadCapture failed:', e.message);
    return res.status(500).json({ error: 'Could not save. Please call us.' });
  }
});

// Morning follow-up email, Mon–Sat 6:45am Central: each lead owner gets the
// open leads whose next step is due today or overdue, plus open leads with
// no next step. Sent through the same Gmail account as estimates and
// proposals (GMAIL_SERVICE_ACCOUNT_KEY / EMAIL_SEND_AS).
exports.kytleadMorningDigest = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'] }).pubsub
  .schedule('45 6 * * 1-6')
  .timeZone('America/Chicago')
  .onRun(async () => {
    let gmail;
    const db = admin.firestore();
    const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const today = `${ct.getFullYear()}-${String(ct.getMonth() + 1).padStart(2, '0')}-${String(ct.getDate()).padStart(2, '0')}`;
    const OPEN = ['new', 'attempted', 'contacted', 'appt', 'hipshot', 'closing', 'scope', 'walkthrough', 'estimating', 'sent', 'followup', 'agreed', 'verbal', 'won']; // LEADS_CHAIN_V1
    const label = { new: 'Lead', attempted: 'Lead (tried to reach)', contacted: 'Lead (talked)', appt: 'Appointment Set', hipshot: 'Hipshot Sent', closing: 'Investor Closing', scope: 'Full Scope Walk', walkthrough: 'Full Scope Walk', estimating: 'Full Scope Walk', sent: 'Proposal Sent', followup: 'Proposal Sent (revisions)', verbal: 'Verbal Yes – Closed – Needs Estimate', agreed: 'Verbal Agreement – Needing Signature', won: 'Signed – Awaiting Deposit' };
    const esc = v => String(v == null ? '' : v).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
    const companies = await db.collection('companies').get();
    for (const co of companies.docs) {
      const leadsSnap = await co.ref.collection('leads').get();
      if (leadsSnap.empty) continue;
      const byOwner = {};
      leadsSnap.forEach(d => {
        const l = d.data();
        if (l.isActivityLog || !OPEN.includes(l.stage)) return;
        if (l.dupOf || l.jobArchived) return; // LEADS_CLEAN_V1: second card, or its job was archived
        if (!l.nextDue && l.jobId) return; // converted: the job carries the next step
        const bucket = !l.nextDue ? 'none' : l.nextDue < today ? 'overdue' : l.nextDue === today ? 'today' : null;
        if (!bucket) return;
        const owner = (l.owner || (co.data().ownerEmail || '')).toLowerCase();
        if (!owner) return;
        (byOwner[owner] = byOwner[owner] || { overdue: [], today: [], none: [] })[bucket].push(l);
      });
      const companyName = co.data().name || 'JTXD Contracting';
      try { gmail = await getGmailClient(sendAsFor(co.id)); }
      catch (e) { console.error('kytleadMorningDigest: Gmail setup failed', co.id, e.message); continue; }
      for (const [email, g] of Object.entries(byOwner)) {
        const total = g.overdue.length + g.today.length + g.none.length;
        if (!total) continue;
        const list = (title, color, arr) => arr.length ? `<h3 style="color:${color};margin:18px 0 6px">${title} (${arr.length})</h3>` + arr.map(l =>
          `<div style="padding:8px 0;border-bottom:1px solid #eee"><strong>${esc(l.name)}</strong> <span style="color:#888">· ${esc(label[l.stage] || l.stage)}</span><br>
           ${l.nextStep ? '→ ' + esc(l.nextStep) : '<em>No next step set</em>'}${l.nextDue && l.nextDue < today ? ' <span style="color:#b91c1c">(due ' + esc(l.nextDue) + ')</span>' : ''}<br>
           <span style="color:#555">${esc(l.phone || '')}${l.email ? ' · ' + esc(l.email) : ''}</span></div>`).join('') : '';
        const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#1a1a1a">
          <h2 style="color:#d97706;margin-bottom:4px">Today's follow-ups</h2>
          <div style="color:#666">${total} lead${total === 1 ? '' : 's'} need you today.</div>
          ${list('🔴 Overdue', '#b91c1c', g.overdue)}${list('🟠 Due today', '#d97706', g.today)}${list('⚠ No next step', '#b91c1c', g.none)}
          <p style="margin-top:20px"><a href="https://jobsmetrix.com/" style="background:#d97706;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open Leads in JobsMetrix</a></p>
          <p style="font-size:12px;color:#999">${esc(companyName)} · KYTLEAD morning follow-ups</p></div>`;
        try {
          const raw = buildRawMessage({
            to: email, fromName: companyName + ' Leads', fromEmail: sendAsFor(co.id),
            subject: `Today's follow-ups: ${g.overdue.length} overdue, ${g.today.length} due today`,
            bodyHtml: html, bodyText: `${total} leads need follow-up today. Open JobsMetrix → Leads → Today.`,
          });
          await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
        } catch (e) { console.warn('kytleadMorningDigest send failed for', email, e.message); }
      }
    }
    return null;
  });

// ============================================================================
// KYTLEAD_V2 (Travis 10/27/26) — Jason's CRM requirements, Phase 1 core.
// The five non-negotiables: every lead has an owner, every open opportunity
// has a next action, every interaction is recorded, every pipeline stage can
// trigger automation, every completed project stays eligible for outreach.
//
// Sequences ("cadences") live in settings/cadences { list: [...] } and are
// edited in the app (Leads -> Sequences). A lead's place in a sequence is
// lead.cadence = { id, name, step, startedAt, nextAt, status, stopReason }.
// Steps are offsets from the start ("Day 4"), and each step is one of:
//   email -- sent automatically through Gmail (reply-to = the lead's owner)
//   sms   -- sent automatically when Plivo is set up; otherwise it becomes a
//            one-tap "Send text" next step for the salesperson
//   call / task -- becomes the lead's next step, due that day
//   stage -- moves the lead (e.g. to Long-term nurture), which can start
//            another sequence
// Automatic messages only go out Mon-Sat during sending hours (Central). Never
// Sundays.
// ============================================================================
const KL2_DEFAULT_CADENCES = [
  {
    id: 'sales-investor', name: 'New lead — Investor', trigger: 'lead_created', audience: 'investor', active: true,
    steps: [
      { value: 0, unit: 'days', action: 'sms', body: 'Hi {first_name}, this is {owner_first} with {company}. Got your request{at_address}. I\'ll call you shortly to talk numbers and timeline. Reply here anytime.' },
      { value: 1, unit: 'days', action: 'call', body: 'Call {first_name}: scope, budget, timeline, set a walkthrough' },
      { value: 2, unit: 'days', action: 'email', subject: 'Your rehab with {company}', body: 'Hi {first_name},\n\nThanks for reaching out about {address_or_project}. We work with investors every week, and we know the numbers have to work: a clear scope, a firm price, and a schedule that respects your holding costs.\n\nThe next step is a quick walkthrough so we can give you a real number, not a guess. What day works for you?\n\n{owner_name}\n{company}' },
      { value: 4, unit: 'days', action: 'sms', body: 'Hi {first_name}, {owner_first} with {company} checking in. Still want a number on the rehab? Happy to walk it this week.' },
      { value: 7, unit: 'days', action: 'call', body: 'Day 7 call to {first_name}: log the outcome' },
      { value: 14, unit: 'days', action: 'email', subject: 'Budgeting your next rehab', body: 'Hi {first_name},\n\nOne thing we see on every flip: the budget is won or lost before demo day. Line-item scopes, materials locked early, and a contractor who tells you about overages before they happen.\n\nWhenever you have a property under contract, or are deciding whether to buy one, send it over. We\'ll give you a rehab number you can underwrite with.\n\n{owner_name}\n{company}' },
      { value: 30, unit: 'days', action: 'stage', stage: 'nurture', body: 'No response after 30 days: move to long-term nurture' },
    ],
  },
  {
    id: 'sales-homeowner', name: 'New lead — Homeowner', trigger: 'lead_created', audience: 'homeowner', active: true,
    steps: [
      { value: 0, unit: 'days', action: 'sms', body: 'Hi {first_name}, this is {owner_first} with {company}. Thanks for reaching out about your project{at_address}! I\'ll give you a call shortly. Reply here anytime.' },
      { value: 1, unit: 'days', action: 'call', body: 'Call {first_name}: what they want, budget, timeline, set a walkthrough' },
      { value: 2, unit: 'days', action: 'email', subject: 'Your project with {company}', body: 'Hi {first_name},\n\nThanks for thinking of us for your project. Here\'s how we work: we come out, walk the space with you, listen to what you want, and give you a clear written estimate. No pressure and no surprises.\n\nWhat day works for a quick walkthrough?\n\n{owner_name}\n{company}' },
      { value: 4, unit: 'days', action: 'sms', body: 'Hi {first_name}, {owner_first} with {company} checking in. Would you still like us to come take a look at your project?' },
      { value: 7, unit: 'days', action: 'call', body: 'Day 7 call to {first_name}: log the outcome' },
      { value: 14, unit: 'days', action: 'email', subject: 'Planning your remodel', body: 'Hi {first_name},\n\nA few things that make every remodel go smoother: decide your must-haves early, pick finishes before work starts, and plan for a small cushion in the budget.\n\nWhenever you\'re ready to talk about your project, just reply to this email. We\'d love to help.\n\n{owner_name}\n{company}' },
      { value: 30, unit: 'days', action: 'stage', stage: 'nurture', body: 'No response after 30 days: move to long-term nurture' },
    ],
  },
  {
    id: 'post-investor', name: 'Project complete — Investor', trigger: 'stage:complete', audience: 'investor', active: true,
    steps: [
      { value: 0, unit: 'days', action: 'email', subject: 'Thank you from {company}', body: 'Hi {first_name},\n\nThank you for trusting us with {address_or_project}. It was a pleasure working with you.\n\nIf anything needs attention, reply to this email and we\'ll take care of it.\n\n{owner_name}\n{company}' },
      { value: 3, unit: 'days', action: 'sms', body: 'Hi {first_name}, {owner_first} with {company}. How does everything look at {address_or_project}? Anything we need to touch up?' },
      { value: 7, unit: 'days', action: 'email', subject: 'Quick favor?', body: 'Hi {first_name},\n\nIf we earned it, a short review helps other investors find a contractor they can trust:\n{review_link}\n\nThank you!\n{owner_name}' },
      { value: 30, unit: 'days', action: 'call', body: 'Personal call to {first_name}: how did the property perform? What\'s next in the pipeline?' },
      { value: 90, unit: 'days', action: 'email', subject: 'What\'s next on your list?', body: 'Hi {first_name},\n\nChecking in: do you have your next acquisition lined up? Send us the address before you close and we\'ll give you a rehab number you can underwrite with.\n\n{owner_name}\n{company}' },
      { value: 6, unit: 'months', action: 'call', body: 'Six-month relationship call to {first_name}: upcoming acquisitions, rehabs, budgets' },
      { value: 12, unit: 'months', action: 'email', subject: 'A year since we worked together', body: 'Hi {first_name},\n\nIt\'s been a year since we finished {address_or_project}. Thank you again for the work. If you have projects planned for the coming year, we\'d love to help you budget them.\n\n{owner_name}\n{company}' },
    ],
  },
  {
    id: 'post-homeowner', name: 'Project complete — Homeowner', trigger: 'stage:complete', audience: 'homeowner', active: true,
    steps: [
      { value: 0, unit: 'days', action: 'email', subject: 'Thank you from {company}', body: 'Hi {first_name},\n\nThank you for letting us into your home. We hope you love the finished project!\n\nIf anything needs attention, just reply to this email and we\'ll take care of it.\n\n{owner_name}\n{company}' },
      { value: 3, unit: 'days', action: 'sms', body: 'Hi {first_name}, {owner_first} with {company}. How is everything with the project? Anything we can help with?' },
      { value: 7, unit: 'days', action: 'email', subject: 'Quick favor?', body: 'Hi {first_name},\n\nIf you\'re happy with your project, would you leave us a short review? It means a lot to a local business:\n{review_link}\n\nThank you!\n{owner_name}' },
      { value: 30, unit: 'days', action: 'call', body: 'Personal follow-up call to {first_name}: still happy? any friends or neighbors planning projects?' },
      { value: 90, unit: 'days', action: 'email', subject: 'Anything else on your list?', body: 'Hi {first_name},\n\nHope you\'re enjoying the finished work. Is there another project on your list, or a friend or neighbor planning one? We\'d be grateful for the chance to help.\n\n{owner_name}\n{company}' },
      { value: 6, unit: 'months', action: 'call', body: 'Six-month check-in call to {first_name}' },
      { value: 12, unit: 'months', action: 'email', subject: 'Your home, one year later', body: 'Hi {first_name},\n\nIt\'s been a year since we finished your project. If you\'re thinking about maintenance or your next renovation, we\'re here to help.\n\n{owner_name}\n{company}' },
    ],
  },
  {
    id: 'nurture', name: 'Long-term nurture', trigger: 'stage:nurture', audience: 'any', active: true,
    steps: [
      { value: 30, unit: 'days', action: 'email', subject: 'Still thinking about that project?', body: 'Hi {first_name},\n\nJust checking in. If the timing is better now, reply to this email and we\'ll get you on the schedule for a walkthrough.\n\n{owner_name}\n{company}' },
      { value: 90, unit: 'days', action: 'call', body: 'Nurture call to {first_name}: has anything changed?' },
      { value: 6, unit: 'months', action: 'email', subject: 'Checking in from {company}', body: 'Hi {first_name},\n\nWe\'re booking projects for the coming season. If you\'re still planning yours, reply here and we\'ll set up a time.\n\n{owner_name}\n{company}' },
    ],
  },
];

const KL2_OPEN = ['new', 'attempted', 'contacted', 'appt', 'hipshot', 'closing', 'scope', 'walkthrough', 'estimating', 'sent', 'followup', 'agreed', 'verbal']; // LEADS_CHAIN_V1
// A sales sequence stops once the lead moves past first contact.
const KL2_SALES_STOP = ['appt', 'hipshot', 'closing', 'scope', 'walkthrough', 'estimating', 'sent', 'followup', 'agreed', 'verbal', 'won', 'deposit', 'complete', 'lost', 'postponed', 'nurture']; // LEADS_CHAIN_V1
const KL2_UNIT_MS = { minutes: 6e4, hours: 36e5, days: 864e5, weeks: 7 * 864e5, months: 30 * 864e5 };

function kl2Digits(p) { const d = String(p || '').replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; }
function kl2Audience(type) {
  const t = String(type || '').toLowerCase();
  if (/investor|flip|rental|landlord|property manager/.test(t)) return 'investor';
  return 'homeowner';
}
function kl2Central(ms) { return new Date(new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago' })); }
function kl2DateStr(ms) { const d = kl2Central(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
// Next moment automatic messages may go out: Mon-Sat, startHour..endHour Central.
function kl2NextSendTime(ms, cfg) {
  const start = Number(cfg.quietStart != null ? cfg.quietStart : 8), end = Number(cfg.quietEnd != null ? cfg.quietEnd : 19);
  for (let i = 0; i < 8 * 24 * 4; i++) {
    const t = ms + i * 15 * 6e4;
    const c = kl2Central(t);
    if (c.getDay() !== 0 && c.getHours() >= start && c.getHours() < end) return t;
  }
  return ms;
}
async function kl2Config(db, companyId) {
  try {
    const s = await db.collection('companies').doc(companyId).collection('settings').doc('cadences').get();
    const d = s.exists ? s.data() : {};
    return { ...d, list: Array.isArray(d.list) && d.list.length ? d.list : KL2_DEFAULT_CADENCES };
  } catch (e) { return { list: KL2_DEFAULT_CADENCES }; }
}
function kl2Pick(cfg, trigger, lead) {
  const aud = kl2Audience(lead.type);
  const cands = cfg.list.filter(c => c.active !== false && c.trigger === trigger && (c.steps || []).length);
  return cands.find(c => c.audience === aud) || cands.find(c => !c.audience || c.audience === 'any') || null;
}
function kl2StepOffset(s) { return (Number(s.value) || 0) * (KL2_UNIT_MS[s.unit] || KL2_UNIT_MS.days); }
function kl2Fill(str, lead, ctx) {
  const first = String(lead.name || '').trim().split(/\s+/)[0] || 'there';
  const ownerName = ctx.ownerName || ctx.company;
  const map = {
    first_name: first, name: lead.name || '', company: ctx.company, owner_name: ownerName,
    owner_first: String(ownerName).split(/\s+/)[0], address: lead.address || '',
    at_address: lead.address ? ' for ' + lead.address : '',
    address_or_project: lead.address || 'your project',
    review_link: ctx.reviewUrl || '(just reply to this email, it means a lot)',
  };
  return String(str || '').replace(/\{(\w+)\}/g, (m, k) => (k in map ? map[k] : m));
}
async function kl2Context(db, companyId, lead, cfg) {
  const co = await db.collection('companies').doc(companyId).get();
  const cd = co.exists ? co.data() : {};
  let company = cd.name || 'JTXD Contracting';
  try { const p = await db.collection('companies').doc(companyId).collection('settings').doc('company').get(); if (p.exists && (p.data().companyName || p.data().name)) company = p.data().companyName || p.data().name; } catch (e) {}
  let ownerName = '';
  const owner = (lead.owner || '').toLowerCase();
  if (owner) {
    try {
      const t = await db.collection('companies').doc(companyId).collection('settings').doc('team').get();
      const data = t.exists ? t.data() : {};
      const members = data.members && typeof data.members === 'object' ? data.members : data;
      const m = Object.values(members).find(v => v && typeof v === 'object' && String(v.email || '').toLowerCase() === owner);
      if (m) ownerName = m.name || '';
    } catch (e) {}
    if (!ownerName) ownerName = owner.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  }
  return { companyId, company, ownerName, ownerEmail: owner, reviewUrl: cfg.reviewUrl || '', companyOwnerEmail: (cd.ownerEmail || '').toLowerCase() };
}
function kl2Enroll(cad, startMs) {
  const first = cad.steps[0];
  return { id: cad.id, name: cad.name, trigger: cad.trigger, step: 0, startedAt: startMs, nextAt: startMs + kl2StepOffset(first), status: 'active' };
}
function kl2Act(type, note, extra) { return { type, note, at: Date.now(), by: 'auto', ...(extra || {}) }; }

async function kl2SendEmail(to, toName, subject, text, ctx, unsubUrl) {
  const gmail = await getGmailClient(sendAsFor(ctx.companyId));
  const esc = v => String(v == null ? '' : v).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1a1a1a;max-width:600px">${text.split(/\n\n+/).map(p => '<p>' + esc(p).replace(/\n/g, '<br>').replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>') + '</p>').join('')}`
    + (unsubUrl ? `<p style="font-size:11px;color:#999;margin-top:24px">Don't want these emails? <a href="${unsubUrl}" style="color:#999">Unsubscribe</a>.</p>` : '') + '</div>';
  const raw = buildRawMessage({ to, toName, replyTo: ctx.ownerEmail || undefined, fromEmail: sendAsFor(ctx.companyId), fromName: ctx.ownerName ? `${ctx.ownerName} | ${ctx.company}` : ctx.company, subject, bodyHtml: html, bodyText: text + (unsubUrl ? `\n\nUnsubscribe: ${unsubUrl}` : '') });
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
}
// Internal alert to a salesperson / manager.
async function kl2Alert(to, subject, lines, companyName, companyId) {
  if (!to) return;
  try {
    const gmail = await getGmailClient(sendAsFor(companyId));
    const esc = v => String(v == null ? '' : v).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
    const html = `<div style="font-family:Arial,sans-serif;max-width:600px;color:#1a1a1a">${lines.map(l => '<p style="margin:6px 0">' + esc(l) + '</p>').join('')}
      <p style="margin-top:18px"><a href="https://jobsmetrix.com/" style="background:#d97706;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open Leads in JobsMetrix</a></p>
      <p style="font-size:12px;color:#999">${esc(companyName)} · KYTLEAD</p></div>`;
    const raw = buildRawMessage({ to, fromName: companyName + ' Leads', fromEmail: sendAsFor(companyId), subject, bodyHtml: html, bodyText: lines.join('\n') });
    await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
  } catch (e) { console.warn('kl2Alert failed', to, e.message); }
}
function kl2UnsubUrl(companyId, leadId, token) {
  const proj = process.env.GCLOUD_PROJECT || 'kytrac-72d91';
  return `https://us-central1-${proj}.cloudfunctions.net/kytleadUnsubscribe?c=${encodeURIComponent(companyId)}&l=${encodeURIComponent(leadId)}&t=${encodeURIComponent(token)}`;
}

// Runs the lead's current sequence step if it is due. Safe to call from
// several places at once: the step is claimed in a transaction first.
async function kl2RunStep(companyId, leadId, cfgIn) {
  const db = admin.firestore();
  const ref = db.collection('companies').doc(companyId).collection('leads').doc(leadId);
  const now = Date.now();
  const claim = await db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists) return null;
    const l = s.data();
    const c = l.cadence;
    if (!c || c.status !== 'active' || !(c.nextAt <= now + 5000)) return null;
    if (c.claimedUntil && c.claimedUntil > now) return null;
    tx.update(ref, { 'cadence.claimedUntil': now + 5 * 6e4 });
    return l;
  });
  if (!claim) return { skipped: true };
  const lead = claim, c = lead.cadence;
  const cfg = cfgIn || await kl2Config(db, companyId);
  const cad = cfg.list.find(x => x.id === c.id);
  const done = async (reason, extra) => ref.update({ 'cadence.status': 'done', 'cadence.nextAt': admin.firestore.FieldValue.delete(), 'cadence.claimedUntil': 0, 'cadence.stopReason': reason, ...(extra || {}) });
  if (!cad || !(cad.steps || [])[c.step]) return done(cad ? 'Finished' : 'Sequence was deleted');
  const step = cad.steps[c.step];
  const auto = step.action === 'email' || step.action === 'sms';
  // Automatic messages wait for sending hours (Mon-Sat, never Sunday).
  if (auto) {
    const ok = kl2NextSendTime(now, cfg);
    if (ok > now + 6e4) { await ref.update({ 'cadence.nextAt': ok, 'cadence.claimedUntil': 0 }); return { deferred: ok }; }
  }
  const ctx = await kl2Context(db, companyId, lead, cfg);
  const patch = {};
  const acts = [];
  const body = kl2Fill(step.body, lead, ctx);
  const assign = step.assign && step.assign !== 'owner' ? step.assign : '';
  const setNext = (text, type, extra) => {
    if (lead.nextAction && lead.nextAction.pending && lead.nextStep) acts.push(kl2Act('note', 'Missed step replaced by the sequence: ' + lead.nextStep));
    patch.nextStep = text; patch.nextDue = kl2DateStr(now);
    patch.nextAction = { type, body: extra || '', pending: true, cadenceId: cad.id, step: c.step, at: now };
    if (assign) patch.owner = assign;
  };
  if (step.action === 'email') {
    if (lead.email && !lead.unsubscribed) {
      const token = lead.unsubToken || crypto.randomBytes(12).toString('hex');
      if (!lead.unsubToken) patch.unsubToken = token;
      const subject = kl2Fill(step.subject || 'Following up', lead, ctx);
      try { await kl2SendEmail(lead.email, lead.name, subject, body, ctx, kl2UnsubUrl(companyId, leadId, token)); acts.push(kl2Act('email', 'Auto email: ' + subject)); patch.lastTouchMs = now; }
      catch (e) { acts.push(kl2Act('note', 'Auto email failed: ' + e.message)); }
    } else acts.push(kl2Act('note', 'Skipped auto email (' + (lead.unsubscribed ? 'unsubscribed' : 'no email address') + ')'));
  } else if (step.action === 'sms') {
    const plivo = companyId === JTXD_COMPANY_ID ? getPlivoClient() : null; // LICENSED_TENANT_V1: no shared texting number
    let ghl = null;
    const to = kl2Digits(lead.phone);
    if (lead.smsOptOut || lead.wrongNumber) acts.push(kl2Act('note', 'Skipped text (' + (lead.smsOptOut ? 'customer opted out' : 'marked wrong number') + ')'));
    else if (!to) acts.push(kl2Act('note', 'Skipped text (no phone number)'));
    else if ((ghl = cfg.autoSms !== false ? await ghlCfg(companyId).catch(() => null) : null)) {   // HIGHLEVEL_V1
      try { const cid = await ghlContactFor(ghl, lead); if (!lead.ghlContactId) patch.ghlContactId = cid; await ghlSendText(ghl, cid, body); acts.push(kl2Act('text', 'Auto text (HighLevel): ' + body.slice(0, 160))); patch.lastTouchMs = now; }
      catch (e) { acts.push(kl2Act('note', 'Auto text failed: ' + e.message)); setNext('Send text: ' + body.slice(0, 70), 'sms', body); }
    } else if (plivo && cfg.autoSms !== false) {
      try { await plivo.client.messages.create(plivo.from, '1' + to, body.slice(0, 600)); acts.push(kl2Act('text', 'Auto text: ' + body.slice(0, 160))); patch.lastTouchMs = now; }
      catch (e) { acts.push(kl2Act('note', 'Auto text failed: ' + e.message)); setNext('Send text: ' + body.slice(0, 70), 'sms', body); }
    } else setNext('Send text: ' + body.slice(0, 70) + (body.length > 70 ? '…' : ''), 'sms', body);
  } else if (step.action === 'call') setNext(body || 'Call', 'call');
  else if (step.action === 'task') setNext(body || 'Task', 'task');
  else if (step.action === 'stage' && step.stage) {
    patch.stage = step.stage; patch.stageChangedAt = now;
    acts.push(kl2Act('stage', (body || 'Sequence moved the lead') + ' → ' + step.stage));
  }
  const nextIdx = c.step + 1;
  if (cad.steps[nextIdx]) {
    patch['cadence.step'] = nextIdx;
    patch['cadence.nextAt'] = Math.max(now + 6e4, c.startedAt + kl2StepOffset(cad.steps[nextIdx]));
    patch['cadence.claimedUntil'] = 0;
  } else if (step.action !== 'stage') {
    patch['cadence.status'] = 'done'; patch['cadence.nextAt'] = admin.firestore.FieldValue.delete(); patch['cadence.claimedUntil'] = 0; patch['cadence.stopReason'] = 'Finished';
  }
  if (step.action === 'stage' && !cad.steps[nextIdx]) {
    // The stage change starts its own sequence (onWrite); just close this one.
    patch['cadence.status'] = 'done'; patch['cadence.nextAt'] = admin.firestore.FieldValue.delete(); patch['cadence.claimedUntil'] = 0; patch['cadence.stopReason'] = 'Finished';
  }
  if (acts.length) patch.activity = admin.firestore.FieldValue.arrayUnion(...acts);
  await ref.update(patch);
  return { ran: step.action };
}

exports.kytleadOnWrite = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'], timeoutSeconds: 120 }).firestore
  .document('companies/{companyId}/leads/{leadId}')
  .onWrite(async (change, context) => {
    const { companyId, leadId } = context.params;
    if (!change.after.exists) return null;
    const a = change.after.data();
    if (a.isActivityLog || a.dupOf) return null; // LEADS_CLEAN_V1: a second card never starts follow-ups
    const b = change.before.exists ? change.before.data() : null;
    const db = admin.firestore();
    const ref = change.after.ref;
    const now = Date.now();
    const patch = {};
    const digits = kl2Digits(a.phone);
    if (digits !== (a.phoneDigits || '')) patch.phoneDigits = digits;
    let cfg = null;
    const getCfg = async () => (cfg = cfg || await kl2Config(db, companyId));

    if (!b) {
      // New lead: owner, duplicate check, instant alert, start the sequence.
      const routing = await db.collection('companies').doc(companyId).collection('settings').doc('notifyRouting').get().catch(() => null);
      const co = await db.collection('companies').doc(companyId).get();
      const fallbackOwner = ((routing && routing.exists && routing.data().sales) || (co.exists && co.data().ownerEmail) || '').toLowerCase();
      if (!a.owner && fallbackOwner) patch.owner = fallbackOwner;
      const leadsCol = db.collection('companies').doc(companyId).collection('leads');
      let dup = null;
      if (digits.length >= 10) { const q = await leadsCol.where('phoneDigits', '==', digits).limit(3).get(); dup = q.docs.find(d => d.id !== leadId); }
      if (!dup && a.email) { const q = await leadsCol.where('email', '==', a.email).limit(3).get(); dup = q.docs.find(d => d.id !== leadId); }
      if (dup) patch.duplicateOf = { id: dup.id, name: dup.data().name || '' };
      const c = await getCfg();
      const dupActive = dup && dup.data().cadence && dup.data().cadence.status === 'active';
      if (!a.cadence && ['new', 'attempted', 'contacted'].includes(a.stage || 'new') && c.autoEnroll !== false) {
        const cad = kl2Pick(c, 'lead_created', a);
        // Same person already getting follow-ups: don't double-text them.
        if (cad && dupActive) patch.activity = admin.firestore.FieldValue.arrayUnion(kl2Act('note', `Not started on "${cad.name}": ${dup.data().name || 'another lead'} with the same contact info is already in a sequence. Merge or start it by hand.`));
        else if (cad) patch.cadence = kl2Enroll(cad, now);
      } else if (!a.cadence && !dupActive) {
        // Created straight into a later stage (e.g. a completed job): that
        // stage's own sequence starts.
        const cad = kl2Pick(c, 'stage:' + (a.stage || 'new'), a);
        if (cad) patch.cadence = kl2Enroll(cad, now);
      }
      const owner = patch.owner || a.owner;
      const ctxName = co.exists ? (co.data().name || 'JTXD Contracting') : 'JTXD Contracting';
      // POST_PROJECT_ON_PAID_V1: a lead the system made from a finished job is
      // not a new sales lead -- no "New lead" alert to the salesperson.
      const isNewSalesLead = a.createdBy !== 'auto' && ['new', 'attempted', 'contacted', undefined, ''].includes(a.stage);
      if (owner && a.createdBy !== owner && isNewSalesLead) {
        await kl2Alert(owner, `New lead: ${a.name || '(no name)'}${a.source ? ' · ' + a.source : ''}`, [
          `New lead assigned to you: ${a.name || '(no name)'}`,
          [a.phone, a.email].filter(Boolean).join(' · '),
          a.address ? 'Property: ' + a.address : '', a.type ? 'Type: ' + a.type : '',
          a.notes ? 'Notes: ' + String(a.notes).slice(0, 400) : '',
          dup ? `⚠ Possible duplicate of ${dup.data().name || 'another lead'}` : '',
          'Reach out right away. Leads contacted in the first hour close far more often.',
        ].filter(Boolean), ctxName, companyId);
      }
    } else {
      // Stage change: stop sales follow-ups, start the stage's own sequence.
      if (a.stage !== b.stage) {
        const cur = a.cadence;
        if (cur && cur.status === 'active' && cur.trigger === 'lead_created' && KL2_SALES_STOP.includes(a.stage)) {
          patch['cadence.status'] = 'stopped'; patch['cadence.nextAt'] = admin.firestore.FieldValue.delete(); patch['cadence.stopReason'] = 'Stage moved to ' + a.stage;
        }
        const c = await getCfg();
        const cad = kl2Pick(c, 'stage:' + a.stage, a);
        if (cad && !(cur && cur.status === 'active' && cur.id === cad.id)) {
          patch.cadence = kl2Enroll(cad, now);
          delete patch['cadence.status']; delete patch['cadence.nextAt']; delete patch['cadence.stopReason'];
          patch.activity = admin.firestore.FieldValue.arrayUnion(kl2Act('note', 'Started sequence: ' + cad.name));
        }
      }
    }
    if (Object.keys(patch).length) await ref.update(patch);
    // Run a step that is due right now (e.g. the "Immediately" text).
    const cadNow = patch.cadence || (a.cadence && a.cadence.status === 'active' && !patch['cadence.status'] ? a.cadence : null);
    const changed = !b || !b.cadence || !a.cadence || patch.cadence || b.cadence.nextAt !== a.cadence.nextAt || b.cadence.status !== a.cadence.status;
    if (cadNow && cadNow.nextAt <= now + 5000 && changed) {
      try { await kl2RunStep(companyId, leadId, await getCfg()); } catch (e) { console.error('kl2 immediate step failed', e.message); }
    }
    return null;
  });

// Every 15 minutes: run due sequence steps and escalate uncontacted leads.
exports.kytleadCadenceRunner = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'], timeoutSeconds: 300 }).pubsub
  .schedule('every 15 minutes').onRun(async () => {
    const db = admin.firestore();
    const now = Date.now();
    const companies = await db.collection('companies').get();
    for (const co of companies.docs) {
      try {
        const leads = co.ref.collection('leads');
        const due = await leads.where('cadence.nextAt', '<=', now).limit(200).get();
        if (!due.empty) {
          const cfg = await kl2Config(db, co.id);
          for (const d of due.docs) {
            if ((d.data().cadence || {}).status !== 'active') continue;
            try { await kl2RunStep(co.id, d.id, cfg); } catch (e) { console.error('kl2 step failed', co.id, d.id, e.message); }
          }
        }
        // Escalation: a new lead nobody has contacted within N hours.
        const fresh = await leads.where('stage', '==', 'new').get();
        if (fresh.empty) continue;
        const cfg = await kl2Config(db, co.id);
        const hours = Number(cfg.escalateHours) > 0 ? Number(cfg.escalateHours) : 2;
        if (kl2NextSendTime(now, cfg) > now + 6e4) continue; // only alert during working hours
        const manager = (cfg.escalateTo || co.data().ownerEmail || '').toLowerCase();
        for (const d of fresh.docs) {
          const l = d.data();
          if (l.isActivityLog || l.escalatedAt || l.lastTouchMs) continue;
          if (!l.createdMs || now - l.createdMs < hours * 36e5) continue;
          const manual = (l.activity || []).some(x => x.by !== 'auto' && x.by !== 'web-form' && ['call', 'text', 'email', 'appt'].includes(x.type));
          if (manual) continue;
          const to = [l.owner, manager].filter((v, i, arr) => v && arr.indexOf(v) === i).join(', ');
          await kl2Alert(to, `⚠ Not contacted yet: ${l.name || 'new lead'} (${hours}+ hrs)`, [
            `${l.name || 'A new lead'} came in ${Math.round((now - l.createdMs) / 36e5)} hours ago and nobody has called, texted or emailed them yet.`,
            `Owner: ${l.owner || 'unassigned'}`, [l.phone, l.email].filter(Boolean).join(' · '),
            'Call now, or reassign the lead in JobsMetrix → Leads.',
          ], co.data().name || 'JTXD Contracting', co.id);
          await d.ref.update({ escalatedAt: now, activity: admin.firestore.FieldValue.arrayUnion(kl2Act('note', `Escalated: not contacted within ${hours} hours`)) });
        }
      } catch (e) { console.error('kytleadCadenceRunner failed for', co.id, e.message); }
    }
    return null;
  });

// When a job is completed, the customer moves into post-project follow-up.
exports.kytleadJobCompleted = functions.firestore
  .document('companies/{companyId}/jobs/{jobId}')
  .onUpdate(async (change, context) => {
    const { companyId, jobId } = context.params;
    const a = change.after.data(), b = change.before.data();
    // POST_PROJECT_ON_PAID_V1 (12/8/26): post-project follow-up (thank-you,
    // review ask, calls) starts only once the job is PAID and closed
    // (Closed Completed) -- not at "Complete – Awaiting Final Payment".
    if (a.status !== 'Closed Completed' || b.status === 'Closed Completed') return null;
    const db = admin.firestore();
    const leads = db.collection('companies').doc(companyId).collection('leads');
    const q = await leads.where('jobId', '==', jobId).limit(5).get();
    if (!q.empty) {
      const l = q.docs.find(d => !d.data().dupOf) || q.docs[0], ld = l.data();
      if (ld.stage !== 'complete') { await l.ref.update({ stage: 'complete', stageChangedAt: Date.now(), activity: admin.firestore.FieldValue.arrayUnion(kl2Act('stage', 'Job paid and closed → post-project follow-up')) }); return null; }
      // Already in Project Complete but held until payment: start it now.
      if (ld.cadence && ld.cadence.status === 'held') {
        // Pick up where it paused (no repeat of steps already sent).
        await l.ref.update({ 'cadence.status': 'active', 'cadence.nextAt': Date.now(), 'cadence.stopReason': admin.firestore.FieldValue.delete(),
          activity: admin.firestore.FieldValue.arrayUnion(kl2Act('note', 'Job paid and closed → post-project follow-up resumed')) });
      }
      return null;
    }
    if (!a.phone && !a.email) return null;
    await leads.add({
      companyId, name: a.client || a.name || 'Customer', phone: a.phone || '', email: a.email || '', address: a.address || '',
      type: a.customerType || '', source: a.leadSource || 'Repeat customer', owner: (a.salesOwner || '').toLowerCase(),
      stage: 'complete', stageChangedAt: Date.now(), jobId, jobNumber: a.jobNumber || '', value: Number(a.contractValue) || 0,
      createdMs: Date.now(), createdBy: 'auto',
      activity: [kl2Act('note', 'Created from completed job ' + (a.jobNumber || '') + ' for post-project follow-up')],
    });
    return null;
  });

// Email unsubscribe link (in every automatic email).
exports.kytleadUnsubscribe = functions.https.onRequest(async (req, res) => {
  const c = String(req.query.c || ''), l = String(req.query.l || ''), t = String(req.query.t || '');
  const page = msg => res.status(200).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 16px;text-align:center"><h2>${msg}</h2></div>`);
  if (!c || !l || !t) return page('This link is not valid.');
  try {
    const ref = admin.firestore().collection('companies').doc(c).collection('leads').doc(l);
    const s = await ref.get();
    if (!s.exists || s.data().unsubToken !== t) return page('This link is not valid.');
    await ref.update({ unsubscribed: true, unsubscribedAt: Date.now(), activity: admin.firestore.FieldValue.arrayUnion(kl2Act('note', 'Customer unsubscribed from emails')) });
    return page('You\'re unsubscribed. You won\'t get these emails anymore.');
  } catch (e) { return page('Something went wrong. Please reply to the email and we\'ll take care of it.'); }
});

// A customer texted the business number: log it on the lead, stop automatic
// follow-ups, and tell the owner. STOP opts them out of texts.
async function kl2InboundText(fromRaw, text) {
  const digits = kl2Digits(fromRaw);
  if (digits.length < 10) return false;
  const db = admin.firestore();
  const companies = await db.collection('companies').get();
  let hit = false;
  for (const co of companies.docs) {
    const q = await co.ref.collection('leads').where('phoneDigits', '==', digits).limit(5).get();
    for (const d of q.docs) {
      const l = d.data();
      if (l.isActivityLog) continue;
      hit = true;
      const stop = /^\s*(stop|unsubscribe|cancel|end|quit|stopall)\s*$/i.test(text);
      const patch = { lastReplyMs: Date.now(), lastTouchMs: Date.now(), activity: admin.firestore.FieldValue.arrayUnion({ type: 'text', note: 'Customer texted: ' + String(text).slice(0, 300), at: Date.now(), by: 'customer', inbound: true }) };
      if (stop) patch.smsOptOut = true;
      if (l.cadence && l.cadence.status === 'active' && (l.cadence.trigger === 'lead_created' || stop)) {
        patch['cadence.status'] = 'stopped'; patch['cadence.nextAt'] = admin.firestore.FieldValue.delete(); patch['cadence.stopReason'] = stop ? 'Customer texted STOP' : 'Customer replied';
      }
      if (!stop) { patch.nextStep = 'Reply to ' + (String(l.name || '').split(' ')[0] || 'customer') + '\'s text'; patch.nextDue = kl2DateStr(Date.now()); patch.nextAction = { type: 'task', pending: true, at: Date.now() }; }
      if (l.stage === 'new' || l.stage === 'attempted') { patch.stage = 'contacted'; patch.stageChangedAt = Date.now(); }
      await d.ref.update(patch);
      if (l.owner && !stop) await kl2Alert(l.owner, `💬 ${l.name || 'A lead'} texted back`, [`${l.name || 'A lead'} (${l.phone}) replied:`, `"${String(text).slice(0, 500)}"`, 'Automatic follow-ups are paused. Reply from your phone.'], co.data().name || 'JTXD Contracting', co.id);
    }
  }
  return hit;
}


// ═══════════════════════════════════════════════════════════
// TODO_HATS_V1 (Travis 11/9/26): to-dos route by hat.
// Hats live in settings/notifyRouting: pm, owner, sales, super, office
// (emails). A to-do created anywhere with a `hat` and no assignee gets the
// person wearing that hat filled in here -- this is how the customer
// portal (which can't read the team list) still lands to-dos on a person.
// ═══════════════════════════════════════════════════════════
async function hatRouting(db, companyId) {
  const r = await db.collection('companies').doc(companyId).collection('settings').doc('notifyRouting').get().catch(() => null);
  const d = (r && r.exists) ? (r.data() || {}) : {};
  return { pm: d.pm || d.ops || '', owner: d.owner || d.ops || '', sales: d.sales || '', super: d.super || '', office: d.office || d.pm || d.ops || '' };
}
async function hatPerson(db, companyId, hat) {
  const r = await hatRouting(db, companyId);
  const email = r[hat] || '';
  if (!email) return { email: '', name: '' };
  let name = email;
  try {
    const q = await db.collection('companies').doc(companyId).collection('team').where('email', '==', email).limit(1).get();
    if (!q.empty) name = q.docs[0].data().name || email;
  } catch (e) {}
  if (name === email) {
    // The app keeps the live roster in settings/team; find the name there.
    try {
      const t = await db.collection('companies').doc(companyId).collection('settings').doc('team').get();
      const walk = o => {
        if (!o || typeof o !== 'object') return null;
        if (String(o.email || '').toLowerCase() === email.toLowerCase() && o.name) return o.name;
        for (const v of Object.values(o)) { const f = walk(v); if (f) return f; }
        return null;
      };
      name = (t.exists && walk(t.data())) || email;
    } catch (e) {}
  }
  return { email, name };
}
function hatJobLabel(job, id) {
  const st = String(job.address || '').split(',')[0].trim();
  return [job.jobNumber || '', st].filter(Boolean).join(' \u00b7 ') || job.name || id;
}

exports.todoHatAssign = functions.firestore
  .document('companies/{companyId}/todos/{todoId}')
  .onCreate(async (snap, context) => {
    const t = snap.data() || {};
    if (!t.hat || t.assignee) return null;
    const p = await hatPerson(admin.firestore(), context.params.companyId, t.hat);
    if (!p.email) return null;
    return snap.ref.update({ assignee: p.email, assigneeName: p.name });
  });

exports.todoHatJobStatus = functions.firestore
  .document('companies/{companyId}/jobs/{jobId}')
  .onUpdate(async (change, context) => {
    const { companyId, jobId } = context.params;
    const a = change.after.data() || {}, b = change.before.data() || {};
    if (a.status === b.status) return null;
    const db = admin.firestore();
    const todos = db.collection('companies').doc(companyId).collection('todos');
    const label = hatJobLabel(a, jobId);
    const add = async (key, hat, text) => {
      const ex = await todos.where('slaKey', '==', key).where('done', '==', false).limit(1).get();
      if (!ex.empty) return;
      const p = await hatPerson(db, companyId, hat);
      await todos.add({
        text, jobId, jobName: label, priority: 'high', hat, slaKey: key,
        assignee: p.email, assigneeName: p.name, done: false,
        source: 'job_status', createdBy: 'system',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    };
    // #2b: deposit paid (job moves to To Be Scheduled) -> PM schedules it.
    if (a.status === 'To Be Scheduled' && !['Permitting', 'In Progress', 'Inspection Pending', 'Complete', 'Closed Completed'].includes(b.status)) {
      await add(`${jobId}_schedule_after_deposit`, 'pm', `Schedule job — ${label} (deposit paid)`);
    }
    // #12: job marked Complete -> Office sends the final invoice and lien waiver.
    if (a.status === 'Complete' && b.status !== 'Closed Completed') {
      await add(`${jobId}_final_invoice`, 'office', `Send final invoice and lien waiver — ${label}`);
    }
    return null;
  });

// TODO_HATS_V1 #3: a change order is approved (customer signed it in the
// portal, or it was approved in the app) -> Office collects the payment
// (change orders are due on receipt) and PM adds it to the scope and tells
// the crew.
exports.todoHatCOApproved = functions.firestore
  .document('companies/{companyId}/jobs/{jobId}/changeorders/{coId}')
  .onWrite(async (change, context) => {
    const { companyId, jobId, coId } = context.params;
    if (!change.after.exists) return null;
    const before = change.before.exists ? change.before.data() : {};
    const after = change.after.data() || {};
    if (!CO_APPROVED.includes(after.status) || CO_APPROVED.includes(before.status)) return null;
    const db = admin.firestore();
    const todos = db.collection('companies').doc(companyId).collection('todos');
    const job = (await db.collection('companies').doc(companyId).collection('jobs').doc(jobId).get()).data() || {};
    const label = hatJobLabel(job, jobId);
    const title = after.title || 'Change Order';
    const amt = Number(after.amount) || 0;
    const amtStr = amt ? ' ($' + amt.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ')' : '';
    const add = async (key, hat, text) => {
      const ex = await todos.where('slaKey', '==', key).limit(1).get();
      if (!ex.empty) return;
      const p = await hatPerson(db, companyId, hat);
      await todos.add({
        text, jobId, jobName: label, coId, priority: 'high', hat, slaKey: key,
        assignee: p.email, assigneeName: p.name, done: false,
        source: 'co_approved', category: 'Change Order', createdBy: 'system',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    };
    await add(`${coId}_co_collect`, 'office', `Collect payment for change order "${title}"${amtStr}, due on receipt — ${label}`);
    await add(`${coId}_co_scope`, 'pm', `Change order "${title}" approved — add it to the scope and tell the crew — ${label}`);
    return null;
  });

// INVOICE_OPEN_TRACK_V1 (Travis 12/2/26): invoice emails' Pay Now link lands
// here first. Records that the customer opened the invoice (the 👁 Viewed
// badge + a job log line on first open), then forwards to the real pay page
// (Xero's online invoice or Stripe). A Stripe checkout link expires after
// 24h, so an expired/finished one is replaced with a fresh session for the
// current balance. Bad or old links fall back to the JobsMetrix site.
// PAY_FALLBACK_V1: when the invoice's online pay link can't work (Stripe or
// Xero disconnected, or an expired Stripe session that can't be refreshed),
// show the customer a clean page with the amount and how to pay instead of
// a dead link, and alert the company right away.
function payFallbackPage(co, inv, balance) {
  const e = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const name = co.companyName || 'Your contractor';
  const amt = '$' + Number(balance || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const payTo = String(co.checkPayableTo || co.companyName || '').trim();
  const phone = String(co.phone || '').trim();
  const email = String(co.email || '').trim();
  const addr = String(co.address || '').trim();
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invoice ${e(inv.number || '')} - ${e(name)}</title>
<style>body{margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#111827}.w{max-width:520px;margin:32px auto;padding:0 16px}.c{background:#fff;border-radius:14px;padding:28px;box-shadow:0 1px 3px rgba(0,0,0,.08)}h1{font-size:1.25rem;margin:0 0 4px}.m{color:#6b7280;font-size:.9rem}.amt{font-size:2rem;font-weight:800;color:#d97706;margin:18px 0 4px}.b{background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:14px;margin-top:18px;font-size:.92rem;line-height:1.5}a{color:#d97706;font-weight:700}</style></head>
<body><div class="w"><div class="c"><h1>${e(name)}</h1><div class="m">Invoice ${e(inv.number || '')}</div>
<div class="amt">${amt}</div><div class="m">Amount due</div>
<div class="b"><strong>Online payment is being updated right now.</strong><br>Thank you for trying to pay. We've been notified and will send you a new payment link shortly. Nothing was charged.</div>
${(phone || email) ? `<div class="b"><strong>Questions or want to pay now?</strong><br>${phone ? `Call or text <a href="tel:${e(phone.replace(/[^0-9+]/g, ''))}">${e(phone)}</a>` : ''}${phone && email ? '<br>' : ''}${email ? `Email <a href="mailto:${e(email)}">${e(email)}</a>` : ''}</div>` : ''}
${payTo ? `<div class="b"><strong>Pay by check</strong><br>Make checks payable to <strong>${e(payTo)}</strong>${addr ? `<br>Mail to: ${e(addr)}` : ''}<br><span class="m">Please write the invoice number on your check.</span></div>` : ''}
</div></div></body></html>`;
}

exports.invoiceOpen = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'], timeoutSeconds: 30 }).https.onRequest(async (req, res) => {
  const fallback = 'https://jobsmetrix.com/';
  try {
    const [companyId, jobId, invoiceId, tok] = String(req.query.t || '').split('~');
    if (!companyId || !jobId || !invoiceId || !tok) return res.redirect(302, fallback);
    const db = admin.firestore();
    const jobRef = db.collection('companies').doc(companyId).collection('jobs').doc(jobId);
    const invRef = jobRef.collection('invoices').doc(invoiceId);
    const snap = await invRef.get();
    if (!snap.exists) return res.redirect(302, fallback);
    const inv = snap.data();
    if (!inv.payToken || inv.payToken !== tok || !inv.payTarget) return res.redirect(302, fallback);
    const first = !inv.viewedAt;
    const upd = { lastViewedAt: admin.firestore.FieldValue.serverTimestamp(), viewCount: admin.firestore.FieldValue.increment(1) };
    if (first) upd.viewedAt = admin.firestore.FieldValue.serverTimestamp();
    let target = inv.payTarget;
    const balance = Math.round(((inv.total || 0) - (inv.amtPaid || 0)) * 100) / 100;
    const unpaid = balance > 0 && inv.status !== 'Paid';
    let payOk = true;
    // STRIPE_BACK_V1: a link emailed earlier with a QuickBooks pay page now opens Stripe instead, once Stripe is connected.
    const toStripe = unpaid && (/checkout\.stripe\.com/.test(target) || await stripeConnectedFor(companyId));
    if (toStripe) {
      payOk = false;
      try {
        const stripe = await getStripeClientForCompany(companyId);
        const sess = inv.stripeCheckoutSessionId ? await stripe.checkout.sessions.retrieve(inv.stripeCheckoutSessionId) : { status: 'expired' };
        if (sess.status === 'open') payOk = true;
        else {
          const jobDoc = await jobRef.get(); const job = jobDoc.data() || {};
          const ns = await stripe.checkout.sessions.create({
            mode: 'payment', payment_method_types: ['card', 'us_bank_account'],
            line_items: [{ price_data: { currency: 'usd', unit_amount: Math.round(balance * 100),
              product_data: { name: (job.name || 'Invoice') + ' - Invoice', description: 'Invoice #' + invoiceId.slice(-6).toUpperCase() } }, quantity: 1 }],
            metadata: { companyId, jobId, invoiceId },
            payment_intent_data: { metadata: { companyId, jobId, invoiceId } },
            success_url: 'https://jobsmetrix.com/?paid=1&invoice=' + invoiceId,
            cancel_url: 'https://jobsmetrix.com/?paid=0&invoice=' + invoiceId,
          });
          target = ns.url;
          Object.assign(upd, { payTarget: ns.url, paymentLink: ns.url, stripeCheckoutSessionId: ns.id, stripeCheckoutSessionCreatedAt: admin.firestore.FieldValue.serverTimestamp() });
          payOk = true;
        }
      } catch (e) { console.warn('invoiceOpen: Stripe refresh failed', e.message); }
    } else if (unpaid && /xero\.com/i.test(target)) {
      const xr = await xeroRef(companyId).get().catch(() => null);
      payOk = !!(xr && xr.exists);
    }
    if (!payOk) {
      const cs = await db.collection('companies').doc(companyId).collection('settings').doc('company').get().catch(() => null);
      const co = (cs && cs.exists) ? cs.data() : {};
      const jobDoc = await jobRef.get().catch(() => null); const job = (jobDoc && jobDoc.exists) ? jobDoc.data() : {};
      const lastAlert = inv.payUnavailableAlertAt && inv.payUnavailableAlertAt.toMillis ? inv.payUnavailableAlertAt.toMillis() : 0;
      upd.payUnavailableAt = admin.firestore.FieldValue.serverTimestamp();
      if (Date.now() - lastAlert > 60 * 60 * 1000) {
        upd.payUnavailableAlertAt = admin.firestore.FieldValue.serverTimestamp();
        const amt = '$' + balance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const who = job.client || 'A customer';
        await jobRef.collection('logs').add({
          date: new Date().toISOString().split('T')[0], type: 'pay_link_unavailable', companyId, jobId, userName: 'Customer',
          notes: `${who} tried to pay invoice ${inv.number || ''} (${amt}) but online payment isn't connected. Send them a new payment link.`,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {});
        if (co.email) {
          await sendBrandedEmail(companyId, {
            to: co.email, toName: co.companyName || '', jobId, docType: 'alert', sentBy: 'JobsMetrix',
            subject: `ACTION NEEDED: ${who} tried to pay ${amt} and couldn't`,
            bodyHtml: `<p><strong>${who}</strong> just opened the Pay Now link for invoice <strong>${inv.number || ''}</strong> on <strong>${job.name || ''}</strong> (${amt} due), but online payment isn't connected right now (the old Stripe/Xero link no longer works).</p><p>They were shown a page saying a new payment link is coming, with your phone, email and check instructions. Connect QuickBooks Payments and resend the invoice, or reach out to them directly.</p>`,
            bodyText: `${who} tried to pay invoice ${inv.number || ''} on ${job.name || ''} (${amt}) but online payment isn't connected. Connect QuickBooks Payments and resend the invoice, or contact them directly.`,
          }).catch(e => console.warn('invoiceOpen: alert email failed', e.message));
        }
      }
      await invRef.update(upd).catch(e => console.warn('invoiceOpen: update failed', e.message));
      res.set('Cache-Control', 'no-store');
      return res.status(200).send(payFallbackPage(co, inv, balance));
    }
    await invRef.update(upd).catch(e => console.warn('invoiceOpen: update failed', e.message));
    if (first) {
      await jobRef.collection('logs').add({
        date: new Date().toISOString().split('T')[0], type: 'invoice_viewed', companyId, jobId,
        notes: `Customer opened invoice ${inv.number || ''} from the email`.trim(), userName: 'Customer',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
    }
    return res.redirect(302, target);
  } catch (e) {
    console.error('invoiceOpen failed', e.message);
    return res.redirect(302, fallback);
  }
});

// QBO_JOBS_V1: when a job becomes signed (moves into a sold status), make
// its QuickBooks job right away. Quiet if QuickBooks isn't connected;
// a failure is written to the job log.
exports.qboJobOnSigned = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 60 })
  .firestore.document('companies/{companyId}/jobs/{jobId}').onWrite(async (change, ctx) => {
    if (!change.after.exists) return null;
    const after = change.after.data(), before = change.before.exists ? change.before.data() : {};
    if (!QBO_SOLD_STATUSES.includes(after.status) || QBO_SOLD_STATUSES.includes(before.status)) return null;
    const { companyId, jobId } = ctx.params;
    if (!(await qboConnected(companyId))) return null;
    try {
      const id = await ensureQboJob(companyId, jobId);
      await change.after.ref.collection('logs').add({ date: new Date().toISOString().split('T')[0], type: 'qbo_job', companyId, jobId, userName: 'QuickBooks',
        notes: `Job created in QuickBooks as "${(await change.after.ref.get()).data().qbJobName || id}".`, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    } catch (e) {
      console.error('qboJobOnSigned failed', e.message);
      await change.after.ref.collection('logs').add({ date: new Date().toISOString().split('T')[0], type: 'qbo_job_failed', companyId, jobId, userName: 'QuickBooks',
        notes: 'Could not create this job in QuickBooks: ' + e.message, createdAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    }
    return null;
  });

// QBO_JOBS_V1: one-time (repeatable) backfill — every signed/active job
// gets its QuickBooks job. Owner / Office Manager only.
// QBO_SYNC_CLOSED_V1 (Travis 12/7/26): {includeClosed:true} also sends finished
// jobs (Closed Won / Closed Completed) so past customers exist in QuickBooks
// for bank reconciliation. Closed Lost and leads are never sent.
const QBO_CLOSED_STATUSES = ['Closed Won', 'Closed Completed', 'Closed', 'Paid', 'Completed'];
exports.qbSyncJobs = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 540 }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId;
  const role = context.auth.token.role || '';
  if (!companyId || (!['Owner', 'Office Manager'].includes(role) && context.auth.token.fullAccessOverride !== true)) throw new functions.https.HttpsError('permission-denied', 'Only an Owner or Office Manager can sync jobs to QuickBooks.');
  if (!(await qboConnected(companyId))) throw new functions.https.HttpsError('failed-precondition', 'QuickBooks is not connected — connect it in Settings first.');
  const snap = await admin.firestore().collection('companies').doc(companyId).collection('jobs').get();
  const realm = await qboRealm(companyId);
  let created = 0, already = 0; const failed = [];
  for (const d of snap.docs) {
    const j = d.data();
    if (!QBO_SOLD_STATUSES.includes(j.status) && !(data && data.includeClosed && QBO_CLOSED_STATUSES.includes(j.status))) continue;
    if (j.qbJobId && j.qbJobRealm === realm) { already++; continue; }
    try { await ensureQboJob(companyId, d.id); created++; }
    catch (e) { failed.push({ job: j.jobNumber || d.id, error: e.message }); }
  }
  return { created, already, failed };
});

// QBO_PAYLINK_V1: customers pay on QuickBooks' page, so check QuickBooks
// for payments every 30 minutes and mark JobsMetrix invoices paid.
exports.qboPaymentPullScheduled = functions.runWith({ secrets: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'], timeoutSeconds: 300 }).pubsub
  .schedule('every 30 minutes').onRun(async () => {
    const companies = await admin.firestore().collection('companies').get();
    for (const c of companies.docs) {
      try {
        if (!(await qboConnected(c.id))) continue;
        const r = await pullQboPayments(c.id);
        if (r.updated.length) console.log('QuickBooks payments pulled', c.id, r.updated.length);
      } catch (e) { console.error('QuickBooks scheduled pull failed for', c.id, e.message); }
    }
    return null;
  });

// ─────────────────────────────────────────────────────────────────────────────
// L10_PACKET_V1 (Travis 12/7/26): the Friday Level 10 meeting, prepared before
// anyone opens JobsMetrix. Every Friday 6:30 AM Central (and on demand from the
// Level 10 page) this builds a packet -- Scorecard (auto numbers recomputed
// server-side and saved into this week's column), headlines (payments, signed,
// finished, new leads), money (collected, owed, A/R, sold-not-invoiced),
// next-14-days schedule by team, Rocks, To-Dos and open Issues -- stores it at
// jobs/_owner/l10Packets/{week} and emails it to settings/l10Packet.to.
// Bank balances stay typed in by hand (no Bluevine connection).
// ─────────────────────────────────────────────────────────────────────────────
const L10_ACTIVE = ['Awaiting Deposit', 'To Be Scheduled', 'Permitting', 'Scheduled', 'In Progress', 'Customer Inspection', 'Occupancy Inspection', 'Inspection Pending'];
function l10ChiDate(d) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d || new Date()); }
function l10AddDays(ymd, n) { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function l10WeekRange(todayYmd) {
  const d = new Date(todayYmd + 'T12:00:00Z'); const dow = d.getUTCDay();
  const start = l10AddDays(todayYmd, dow === 0 ? -6 : 1 - dow), end = l10AddDays(start, 6);
  return { start, end, startMs: Date.parse(start + 'T06:00:00Z'), endMs: Date.parse(l10AddDays(end, 1) + 'T05:59:59Z') };
}
function l10Ms(v) { if (!v) return 0; if (typeof v === 'number') return v; if (v.toMillis) return v.toMillis(); const t = Date.parse(v); return isNaN(t) ? 0 : t; }
const l10Esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const l10Money = v => (v < 0 ? '-' : '') + '$' + Math.abs(Math.round(Number(v) || 0)).toLocaleString('en-US');

async function buildL10Packet(companyId) {
  const db = admin.firestore();
  const co = db.collection('companies').doc(companyId);
  const today = l10ChiDate();
  const wr = l10WeekRange(today);
  const jobsSnap = await co.collection('jobs').get();
  const jobs = jobsSnap.docs.filter(d => d.id !== '_owner').map(d => ({ id: d.id, ...d.data() })).filter(j => !j.archived);
  const jobVal = j => Number(j.contractValue) || Number(j.estPrice) || 0;
  const label = j => (j.address || j.name || j.jobNumber || '').split(',')[0];

  // Invoices for jobs that can carry money
  const moneyJobs = jobs.filter(j => L10_ACTIVE.includes(j.status) || ['Complete', 'Closed Completed', 'Closed Won'].includes(j.status));
  let collectedWk = 0, dueUnpaid = 0, owedFinished = 0, arTotal = 0, soldNotInvoiced = 0;
  const payments = [];
  await Promise.all(moneyJobs.map(async j => {
    const s = await co.collection('jobs').doc(j.id).collection('invoices').get().catch(() => null);
    let invoiced = 0;
    (s ? s.docs : []).forEach(d => {
      const inv = d.data();
      if (String(inv.status || '').toLowerCase() === 'draft' || inv.voided || inv.status === 'Void') return;
      const total = Number(inv.total) || 0, paid = Number(inv.amtPaid) || 0, bal = Math.max(0, total - paid);
      invoiced += total;
      if (inv.paidDate && inv.paidDate >= wr.start && inv.paidDate <= wr.end && paid > 0) { collectedWk += paid; payments.push({ who: j.client || '', job: label(j), num: inv.number || '', amt: paid }); }
      if (bal > 0.005 && inv.dueDate && inv.dueDate <= wr.end) dueUnpaid += bal;
      if (bal > 0.005) arTotal += bal;
      if (bal > 0.005 && ['Customer Inspection', 'Occupancy Inspection', 'Inspection Pending', 'Complete', 'Closed Completed'].includes(j.status)) owedFinished += bal;
    });
    if (L10_ACTIVE.includes(j.status)) soldNotInvoiced += Math.max(0, jobVal(j) - invoiced);
  }));

  // Scorecard auto numbers (same rules as the Level 10 page)
  const inProg = jobs.filter(j => j.status === 'In Progress');
  const auto = {};
  if (collectedWk + dueUnpaid > 0) auto.pctCollected = Math.round(collectedWk / (collectedWk + dueUnpaid) * 100);
  auto.moneyOwed = Math.round(owedFinished);
  auto.jobsDelayed = inProg.filter(j => j.endDate && j.endDate < today).length;
  auto.awaitingInspect = jobs.filter(j => ['Customer Inspection', 'Inspection Pending', 'Occupancy Inspection'].includes(j.status)).length;
  const byLead = {};
  jobs.filter(j => ['Scheduled', 'In Progress', 'Permitting'].includes(j.status) && j.endDate).forEach(j => {
    const lead = j.superintendent || j.teamLead || 'Unassigned';
    if (!byLead[lead] || j.endDate > byLead[lead]) byLead[lead] = j.endDate;
  });
  const dd = Object.values(byLead).map(e => Math.max(0, Math.round((Date.parse(e + 'T12:00:00Z') - Date.parse(today + 'T12:00:00Z')) / 864e5)));
  auto.daysBooked = dd.length ? Math.min(...dd) : 0;
  let missing = 0;
  await Promise.all(inProg.map(async j => {
    const ref = co.collection('jobs').doc(j.id);
    const [r, e] = await Promise.all([ref.collection('receipts').get().catch(() => null), ref.collection('expenses').get().catch(() => null)]);
    let hit = false;
    if (r) r.forEach(d => { const ms = l10Ms(d.data().createdAt); if (ms >= wr.startMs && ms <= wr.endMs) hit = true; });
    if (e) e.forEach(d => { const x = d.data(); if (x.date && x.date >= wr.start && x.date <= wr.end) hit = true; });
    if (!hit) missing++;
  }));
  auto.missingReceipts = missing;
  const leadsSnap = await co.collection('leads').get().catch(() => null);
  let appts = 0, hips = 0, won = 0, mktHrs = 0, convos = 0; const newLeads = [];
  (leadsSnap ? leadsSnap.docs : []).forEach(d => {
    const l = d.data();
    if (l.dupOf) return; // LEADS_CLEAN_V1
    (l.activity || []).forEach(a => { if (a.at >= wr.startMs && a.at <= wr.endMs && a.by !== 'auto') { if (a.type === 'appt' || a.type === 'lunch') appts++; if (a.type === 'hipshot') hips++; if (a.type === 'marketing') mktHrs += Number(a.hours) || 0; if (['call', 'text', 'email'].includes(a.type)) convos++; } });
    if (!l.isActivityLog && l.wonAt >= wr.startMs && l.wonAt <= wr.endMs) won++;
    const c = l10Ms(l.createdAt) || ((l.activity || [])[0] || {}).at || 0;
    if (!l.isActivityLog && c >= wr.startMs && c <= wr.endMs) newLeads.push(l.name || l.contactName || l.company || 'New lead');
  });
  auto.salesAppts = appts; auto.hipshots = hips; auto.salesClosed = won;
  // EFFORT_SCORECARD_V1: effort that leads to signed work, counted the week it happens.
  let propSent = 0, propSentN = 0, signedVal = 0, signedN = 0;
  await Promise.all(jobs.map(async j => {
    const ps = await co.collection('jobs').doc(j.id).collection('proposals').get().catch(() => null);
    (ps ? ps.docs : []).forEach(d => {
      const p = d.data(); if (!p.status || p.status === 'draft') return;
      const tot = Number((p.snapshot && p.snapshot.grandTotal) || 0) || jobVal(j);
      const sent = l10Ms(p.sentAt) || l10Ms(p.createdAt);
      if (sent >= wr.startMs && sent <= wr.endMs) { propSent += tot; propSentN++; }
      const sg = p.status === 'approved' ? (l10Ms(p.respondedAt) || l10Ms(p.signedAt) || l10Ms(p.updatedAt)) : 0;
      if (sg >= wr.startMs && sg <= wr.endMs) { signedVal += tot; signedN++; }
    });
  }));
  auto.marketingHours = Math.round(mktHrs * 10) / 10; auto.conversations = convos;
  auto.proposalsSent = Math.round(propSent); auto.signedValue = Math.round(signedVal);
  const effort = { mktHrs: auto.marketingHours, convos, appts, hips, newLeads: newLeads.length, propSent, propSentN, signedVal, signedN };

  // Owner-portal data
  const op = co.collection('jobs').doc('_owner');
  const [mS, rS, tS, iS] = await Promise.all(['metrics', 'rocks', 'todos', 'issues'].map(n => op.collection(n).get().catch(() => ({ docs: [] }))));
  const metrics = mS.docs.map(d => ({ id: d.id, ...d.data() })).filter(m => !m.retired).sort((a, b) => (a.order || 0) - (b.order || 0));
  for (const m of metrics) {
    const v = m.auto ? auto[m.auto] : undefined;
    if (v === undefined || v === null || Number.isNaN(v)) continue;
    if ((m.values || {})[wr.start] === v) continue;
    await op.collection('metrics').doc(m.id).update({ ['values.' + wr.start]: v, autoUpdatedMs: Date.now() }).catch(() => {});
    m.values = { ...(m.values || {}), [wr.start]: v };
  }
  const q = (() => { const [y, mo] = today.split('-').map(Number); return y + '-Q' + (Math.floor((mo - 1) / 3) + 1); })();
  const rocks = rS.docs.map(d => d.data()).filter(r => !r.quarter || r.quarter === q);
  const todosAll = tS.docs.map(d => d.data());
  const todosOpen = todosAll.filter(t => !t.done);
  const todosDone = todosAll.filter(t => t.done && t.doneAt && t.doneAt >= l10AddDays(wr.start, -7));
  const issues = iS.docs.map(d => d.data()).filter(i => i.status !== 'Solved' && i.list !== 'Long-term').sort((a, b) => (a.priority || 99) - (b.priority || 99) || (a.createdAtMs || 0) - (b.createdAtMs || 0));

  // Headlines
  const signed = jobs.filter(j => { const ms = l10Ms(j.signedAt); return ms >= wr.startMs && ms <= wr.endMs; });
  const finished = jobs.filter(j => { const ms = l10Ms(j.completedAt); return ms >= wr.startMs && ms <= wr.endMs; });

  // Schedule, next 14 days
  const horizon = l10AddDays(today, 14);
  const sched = jobs.filter(j => ['Scheduled', 'In Progress', 'Permitting', 'To Be Scheduled'].includes(j.status) && j.startDate && j.startDate <= horizon && (!j.endDate || j.endDate >= today))
    .sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)));
  const unscheduled = jobs.filter(j => ['To Be Scheduled', 'Awaiting Deposit'].includes(j.status) && !j.startDate);

  // HTML
  const on = (m, v) => { if (v === undefined || v === null || v === '' || m.goal === '' || m.goal == null) return null; const g = Number(m.goal); return m.higherIsBetter === false ? Number(v) <= g : Number(v) >= g; };
  const fmt = (m, v) => v === undefined || v === null || v === '' ? '—' : (m.unit === '$' ? l10Money(v) : m.unit === '%' ? v + '%' : String(v));
  const th = 'style="text-align:left;padding:6px 8px;background:#f3f4f6;font-size:12px;border-bottom:1px solid #e5e7eb"';
  const td = 'style="padding:6px 8px;font-size:13px;border-bottom:1px solid #f0f0f0;vertical-align:top"';
  const tdr = 'style="padding:6px 8px;font-size:13px;border-bottom:1px solid #f0f0f0;text-align:right;white-space:nowrap"';
  const h2 = t => `<h2 style="font-size:16px;color:#b45309;border-bottom:2px solid #d97706;padding-bottom:4px;margin:22px 0 8px">${t}</h2>`;
  const pill = (t, c) => `<span style="font-size:11px;font-weight:700;padding:1px 8px;border-radius:999px;border:1px solid ${c};color:${c}">${l10Esc(t)}</span>`;
  const sc = metrics.map(m => { const v = (m.values || {})[wr.start]; const ok = on(m, v);
    return `<tr><td ${td}>${l10Esc(m.name)}${m.auto ? ' <span style="color:#2563eb;font-size:11px">⚡</span>' : ''}</td><td ${td}>${l10Esc(m.owner || '')}</td><td ${tdr}>${m.higherIsBetter === false ? '≤' : '≥'} ${l10Esc(fmt(m, m.goal))}</td><td ${tdr}><b style="color:${ok === false ? '#dc2626' : ok ? '#059669' : '#6b7280'}">${l10Esc(fmt(m, v))}</b></td></tr>`; }).join('');
  const offTrack = metrics.filter(m => on(m, (m.values || {})[wr.start]) === false).length;
  const blanks = metrics.filter(m => { const v = (m.values || {})[wr.start]; return v === undefined || v === null || v === ''; }).map(m => m.name);
  const kpi = (l, v) => `<td style="padding:8px 10px;border:1px solid #e5e7eb;border-radius:6px"><div style="font-size:11px;color:#6b7280;text-transform:uppercase">${l}</div><div style="font-size:18px;font-weight:800">${v}</div></td>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111;max-width:760px">
<h1 style="font-size:22px;margin:0">Level 10 — Friday ${l10Esc(today)}</h1>
<div style="color:#6b7280;font-size:13px">Week of ${wr.start} to ${wr.end} · prepared automatically by JobsMetrix</div>
${h2('Sales effort this week')}
<div style="font-size:12px;color:#6b7280;margin-bottom:6px">Effort counts the week it's done; signed work follows weeks later. 2027 plan: $52,700 signed a week = 5% profit, $35,400 = break-even.</div>
<table style="width:100%;border-collapse:collapse"><tr><th ${th}>Measure</th><th ${th} style="text-align:right">Goal</th><th ${th} style="text-align:right">This week</th><th ${th}>Progress</th></tr>
${[['📣 Marketing hours', effort.mktHrs, 10, false], ['Calls / texts / emails', effort.convos, 15, false], ['Appointments / lunches', effort.appts, 4, false], ['Hipshots', effort.hips, 10, false], ['New leads', effort.newLeads, null, false], ['Proposals sent (' + effort.propSentN + ')', effort.propSent, 81000, true], ['Signed (' + effort.signedN + ')', effort.signedVal, 52700, true]].map(([l, v, g, $]) => { const hit = g != null && v >= g; const pct = g ? Math.min(100, Math.round(v / g * 100)) : null; return `<tr><td ${td}>${l10Esc(l)}</td><td ${tdr}>${g == null ? '—' : ($ ? l10Money(g) : g)}</td><td ${tdr}><b style="color:${hit ? '#059669' : '#111'}">${$ ? l10Money(v) : v}${hit ? ' ✓' : ''}</b></td><td ${td} style="width:28%">${pct == null ? '' : `<div style="background:#e5e7eb;border-radius:4px;height:8px"><div style="background:${hit ? '#059669' : '#2563eb'};width:${pct}%;height:8px;border-radius:4px"></div></div>`}</td></tr>`; }).join('')}
</table>
${h2('At a glance')}
<table cellspacing="6" style="width:100%"><tr>${kpi('Collected this week', l10Money(collectedWk))}${kpi('Owed on finished jobs', l10Money(owedFinished))}${kpi('All unpaid invoices', l10Money(arTotal))}${kpi('Sold, not yet invoiced', l10Money(soldNotInvoiced))}</tr></table>
${h2(`Scorecard · ${metrics.length - offTrack - blanks.length} on track · ${offTrack} off track`)}
${metrics.length ? `<table style="width:100%;border-collapse:collapse"><tr><th ${th}>Measurable</th><th ${th}>Owner</th><th ${th}>Goal</th><th ${th}>This week</th></tr>${sc}</table>` : '<p>No measurables set up.</p>'}
${blanks.length ? `<p style="font-size:12px;color:#b45309">Fill in during the meeting: ${blanks.map(l10Esc).join(', ')}</p>` : ''}
${h2('Headlines')}
<ul style="font-size:13px;line-height:1.6;margin:0;padding-left:18px">
${payments.length ? payments.map(p => `<li>💵 ${l10Esc(p.who || p.job)} paid ${l10Money(p.amt)} (${l10Esc(p.num)})</li>`).join('') : '<li>No payments recorded this week.</li>'}
${signed.map(j => `<li>✍️ Signed: ${l10Esc(label(j))}${j.client ? ' — ' + l10Esc(j.client) : ''} (${l10Money(jobVal(j))})</li>`).join('')}
${finished.map(j => `<li>✅ Finished: ${l10Esc(label(j))}</li>`).join('')}
${newLeads.length ? `<li>📥 ${newLeads.length} new lead${newLeads.length === 1 ? '' : 's'}: ${newLeads.slice(0, 8).map(l10Esc).join(', ')}</li>` : ''}
</ul>
${h2('Schedule — next 14 days')}
${sched.length ? `<table style="width:100%;border-collapse:collapse"><tr><th ${th}>Job</th><th ${th}>Team</th><th ${th}>Start</th><th ${th}>End</th><th ${th}>Status</th></tr>${sched.map(j => `<tr><td ${td}>${l10Esc(label(j))}<br><span style="color:#6b7280;font-size:11px">${l10Esc(j.jobNumber || '')}</span></td><td ${td}>${l10Esc(j.superintendent || j.teamLead || j.crew || 'Unassigned')}</td><td ${td}>${l10Esc(j.startDate)}</td><td ${td}>${l10Esc(j.endDate || '')}</td><td ${td}>${j.status === 'In Progress' && j.endDate && j.endDate < today ? pill('Past end date', '#dc2626') : l10Esc(j.status)}</td></tr>`).join('')}</table>` : '<p style="font-size:13px">Nothing scheduled in the next 14 days.</p>'}
${unscheduled.length ? `<p style="font-size:13px"><b>Sold but not on the schedule:</b> ${unscheduled.map(j => l10Esc(label(j))).join(', ')}</p>` : ''}
${h2(`Rocks · ${q}`)}
${rocks.length ? `<table style="width:100%;border-collapse:collapse"><tr><th ${th}>Rock</th><th ${th}>Owner</th><th ${th}>Due</th><th ${th}>Status</th></tr>${rocks.map(r => `<tr><td ${td}>${l10Esc(r.title)}</td><td ${td}>${l10Esc(r.owner || '')}</td><td ${td}>${l10Esc(r.due || '')}</td><td ${td}>${pill(r.status || 'On Track', r.status === 'Done' ? '#059669' : r.status === 'Off Track' || r.status === 'Not Done' ? '#dc2626' : '#2563eb')}</td></tr>`).join('')}</table>` : '<p style="font-size:13px">No Rocks for this quarter.</p>'}
${h2(`To-Dos · ${todosOpen.length} open`)}
${todosOpen.length ? `<table style="width:100%;border-collapse:collapse"><tr><th ${th}>To-Do</th><th ${th}>Who</th><th ${th}>Due</th></tr>${todosOpen.map(t => `<tr><td ${td}>${l10Esc(t.text)}</td><td ${td}>${l10Esc(t.owner || '')}</td><td ${td}>${t.due && t.due < today ? `<b style="color:#dc2626">${l10Esc(t.due)}</b>` : l10Esc(t.due || '')}</td></tr>`).join('')}</table>` : '<p style="font-size:13px">No open to-dos.</p>'}
${todosDone.length ? `<p style="font-size:12px;color:#059669">Done since last meeting: ${todosDone.map(t => l10Esc(t.text)).join('; ')}</p>` : ''}
${h2(`Issues for IDS · ${issues.length} open`)}
${issues.length ? `<ol style="font-size:13px;line-height:1.6;margin:0;padding-left:20px">${issues.slice(0, 15).map(i => `<li>${l10Esc(i.title)}${i.raisedBy ? ` <span style="color:#6b7280">(${l10Esc(i.raisedBy)})</span>` : ''}</li>`).join('')}</ol>` : '<p style="font-size:13px">No open issues.</p>'}
<p style="font-size:11px;color:#9ca3af;margin-top:24px">Bank balances (checking, Retained Earnings and other buckets) aren't connected to JobsMetrix — enter them on the Scorecard during the meeting.</p>
</div>`;
  const packet = { week: wr.start, builtAt: admin.firestore.FieldValue.serverTimestamp(), builtFor: today, html,
    summary: { collectedWk, owedFinished, arTotal, soldNotInvoiced, offTrack, blanks: blanks.length, payments: payments.length, signed: signed.length, finished: finished.length, newLeads: newLeads.length, openTodos: todosOpen.length, openIssues: issues.length } };
  await op.collection('l10Packets').doc(wr.start).set(packet);
  return packet;
}

async function emailL10Packet(companyId, packet, to) {
  if (!to || !to.length) return false;
  for (const addr of to) {
    await sendBrandedEmail(companyId, { to: addr, toName: '', subject: `Level 10 packet — Friday ${packet.builtFor}`, bodyHtml: packet.html,
      bodyText: `Your Level 10 packet for ${packet.builtFor} is ready in JobsMetrix (Owner Portal → Level 10).`, docType: 'l10', sentBy: 'JobsMetrix' })
      .catch(e => console.warn('L10 packet email failed', addr, e.message));
  }
  return true;
}

exports.l10PacketWeekly = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'], timeoutSeconds: 300, memory: '512MB' }).pubsub
  .schedule('30 6 * * 5').timeZone('America/Chicago').onRun(async () => {
    const companies = await admin.firestore().collection('companies').get();
    for (const c of companies.docs) {
      const cfg = await c.ref.collection('settings').doc('l10Packet').get().catch(() => null);
      if (!cfg || !cfg.exists || cfg.data().enabled !== true) continue;
      try { const p = await buildL10Packet(c.id); await emailL10Packet(c.id, p, cfg.data().to || []); }
      catch (e) { console.error('L10 packet failed for', c.id, e); }
    }
    return null;
  });

exports.l10PacketNow = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'], timeoutSeconds: 300, memory: '512MB' }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId;
  if (!companyId || (context.auth.token.role !== 'Owner' && context.auth.token.fullAccessOverride !== true)) throw new functions.https.HttpsError('permission-denied', 'Only an Owner can build the Level 10 packet.');
  const p = await buildL10Packet(companyId);
  if (data && data.email) { const cfg = await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('l10Packet').get().catch(() => null); await emailL10Packet(companyId, p, (cfg && cfg.exists && cfg.data().to) || []); }
  return { week: p.week, html: p.html, summary: p.summary };
});

// ─────────────────────────────────────────────────────────────────────────────
// OWNER_CASH_QBO_V1 (Travis 12/9/26): the Owner cash board's "Regular
// checking" balance comes from QuickBooks every morning (Mon–Sat 6:10 AM CT)
// and on demand, instead of being typed in. It reads the QuickBooks bank
// account that matches settings/ownerCash.bankMatch (default "3457", the
// Bluevine Regular Checking) -- its QuickBooks balance, which is current once
// the bank feed transactions are reviewed/added in QuickBooks.
// ─────────────────────────────────────────────────────────────────────────────
const QBO_SECRETS_LIST = ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET', 'QBO_REDIRECT_URI', 'QBO_ENVIRONMENT', 'QBO_TOKEN_ENCRYPTION_KEY'];
async function pullOwnerCashFromQbo(companyId) {
  const db = admin.firestore();
  const ref = db.collection('companies').doc(companyId).collection('settings').doc('ownerCash');
  const cur = (await ref.get()).data() || {};
  const match = String(cur.bankMatch || '3457');
  const r = await qboFetch(companyId, 'GET', `query?query=${encodeURIComponent("SELECT Id, Name, AcctNum, AccountType, CurrentBalance, Active FROM Account WHERE AccountType = 'Bank'")}`);
  const accts = ((r.QueryResponse || {}).Account || []).filter(a => a.Active !== false);
  const list = accts.map(a => ({ id: a.Id, name: a.Name, num: a.AcctNum || '', balance: Number(a.CurrentBalance) || 0 }));
  const hit = accts.find(a => cur.bankQboId && a.Id === cur.bankQboId) || accts.find(a => String(a.Name || '').includes(match) || String(a.AcctNum || '').includes(match));
  if (!hit) {
    await ref.set({ bankSyncError: `No QuickBooks bank account matching "${match}" yet. Connect Bluevine ${match} to QuickBooks (Banking → Link account).`, bankSyncAt: Date.now(), bankAccounts: list }, { merge: true });
    return { ok: false, accounts: list, error: `No QuickBooks bank account matching "${match}"` };
  }
  const bal = Math.round((Number(hit.CurrentBalance) || 0) * 100) / 100;
  const date = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  await ref.set({ checkingBalance: bal, checkingBalanceDate: date, updatedBy: 'QuickBooks (' + (hit.Name || match) + ')', bankQboId: hit.Id, bankQboName: hit.Name || '', bankSyncAt: Date.now(),
    bankSyncError: admin.firestore.FieldValue.delete(), bankAccounts: list,
    balanceHistory: admin.firestore.FieldValue.arrayUnion({ at: Date.now(), balance: bal }) }, { merge: true });
  return { ok: true, balance: bal, date, account: hit.Name, accounts: list };
}
exports.ownerCashDailyPull = functions.runWith({ secrets: QBO_SECRETS_LIST, timeoutSeconds: 120 }).pubsub
  .schedule('10 6 * * 1-6').timeZone('America/Chicago').onRun(async () => {
    const companies = await admin.firestore().collection('companies').get();
    for (const c of companies.docs) {
      const q = await c.ref.collection('settings').doc('quickbooks').get().catch(() => null);
      if (!q || !q.exists || q.data().connected !== true) continue;
      const oc = await c.ref.collection('settings').doc('ownerCash').get().catch(() => null);
      if (!oc || !oc.exists || oc.data().bankSync === false) continue;
      // OWNER_CASH_QBO_V2 (12/9/26): QuickBooks' book balance can run ahead of
      // the bank (QuickBooks Payments deposits held/in transit, bank-feed items
      // not added). Never overwrite a balance the owner typed in from the bank;
      // the "Pull from QuickBooks" button still pulls on demand.
      if (!/^QuickBooks/.test(String(oc.data().updatedBy || ''))) continue;
      try { await pullOwnerCashFromQbo(c.id); } catch (e) { console.warn('ownerCashDailyPull', c.id, e.message); await oc.ref.set({ bankSyncError: e.message, bankSyncAt: Date.now() }, { merge: true }).catch(() => {}); }
    }
    return null;
  });
exports.ownerCashPullNow = functions.runWith({ secrets: QBO_SECRETS_LIST, timeoutSeconds: 60 }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId;
  if (!companyId || (context.auth.token.role !== 'Owner' && context.auth.token.fullAccessOverride !== true)) throw new functions.https.HttpsError('permission-denied', 'Owner only.');
  if (data && data.bankQboId) await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('ownerCash').set({ bankQboId: String(data.bankQboId) }, { merge: true });
  try { return await pullOwnerCashFromQbo(companyId); } catch (e) { throw new functions.https.HttpsError('internal', e.message); }
});

// ─────────────────────────────────────────────────────────────────────────────
// PLAID_BANK_V1 (Travis 12/9/26): read-only Bluevine through Plaid.
// "Every morning say here's what was deposited and spent yesterday, verify the
// receipts were added, tell me what to move to each bucket."
//  • plaidLinkToken / plaidExchange: Owner-only. The access token is stored
//    encrypted in bankData/{companyId} (top-level, no client rules = no client
//    can read it). Transactions live in bankData/{companyId}/txns, server-only.
//  • pullBank(companyId): live balances (/accounts/balance/get) + new
//    transactions (/transactions/sync). The Regular Checking balance (mask
//    settings/ownerCash.bankMatch, default 3457) goes onto the Owner cash board
//    with updatedBy "Bluevine (Plaid)", so QuickBooks' book balance never
//    overwrites it.
//    only when settings/bankReport.enabled is true.
// Read-only: nothing here can move money.
// ─────────────────────────────────────────────────────────────────────────────
const PLAID_SECRETS = ['PLAID_CLIENT_ID', 'Plaid_Secret', 'PLAID_ENV', 'QBO_TOKEN_ENCRYPTION_KEY', 'GMAIL_SERVICE_ACCOUNT_KEY'];
async function plaidPost(path, body) {
  const env = String(process.env.PLAID_ENV || 'sandbox').trim().toLowerCase();
  const host = env === 'production' ? 'production' : 'sandbox';
  const r = await fetch(`https://${host}.plaid.com${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: String(process.env.PLAID_CLIENT_ID || '').trim(), secret: String(process.env.Plaid_Secret || '').trim(), ...body }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_message || j.display_message || ('Plaid ' + r.status)); e.code = j.error_code; throw e; }
  return j;
}
function plaidOwnerCheck(context) {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId;
  if (!companyId || (context.auth.token.role !== 'Owner' && context.auth.token.fullAccessOverride !== true)) throw new functions.https.HttpsError('permission-denied', 'Owner only.');
  return companyId;
}
const bankRef = companyId => admin.firestore().collection('bankData').doc(companyId);
const ctDay = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const $f = v => (v < 0 ? '-$' : '$') + Math.abs(Math.round((Number(v) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// BANK_CHECK_V1 (Travis 12/31/26): bank ledger screenshot -> charges not in JobsMetrix -> office to-dos.
exports.bankCheckRun = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 300, memory: '1GB' }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId;
  const email = String(context.auth.token.email || '').toLowerCase();
  let ok = context.auth.token.role === 'Owner' || context.auth.token.fullAccessOverride === true;
  if (!ok && companyId) { const r = await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('notifyRouting').get().catch(() => null); ok = !!(r && r.exists && String((r.data() || {}).office || '').toLowerCase() === email); }
  if (!companyId || !ok) throw new functions.https.HttpsError('permission-denied', 'Owner or office only.');
  const paths = (Array.isArray(data && data.paths) ? data.paths : []).filter(p => typeof p === 'string' && p.startsWith(`companies/${companyId}/jobs/_bank/photos/`));
  if (!paths.length) throw new functions.https.HttpsError('invalid-argument', 'Add a screenshot first.');
  try { return await require('./bank-check').bcRun(admin, companyId, paths, email, process.env.ANTHROPIC_API_KEY); }
  catch (e) { console.error('bankCheckRun', e.message); throw new functions.https.HttpsError('internal', e.message); }
});

// RECEIPT_ITEMS_V1 (Travis 1/2/27): read the line items off a job's receipt photos.
exports.receiptReadItems = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 540, memory: '1GB' }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId;
  if (!companyId || (context.auth.token.role !== 'Owner' && context.auth.token.fullAccessOverride !== true)) throw new functions.https.HttpsError('permission-denied', 'Owner only.');
  const jobId = String((data && data.jobId) || '');
  if (!/^[A-Za-z0-9_-]{6,60}$/.test(jobId)) throw new functions.https.HttpsError('invalid-argument', 'Pick a job.');
  try { return await require('./receipt-items').riRunJob(admin, companyId, jobId, process.env.ANTHROPIC_API_KEY, !!(data && data.force)); }
  catch (e) { console.error('receiptReadItems', e.message); throw new functions.https.HttpsError('internal', e.message); }
});

exports.plaidLinkToken = functions.runWith({ secrets: PLAID_SECRETS, timeoutSeconds: 30 }).https.onCall(async (data, context) => {
  const companyId = plaidOwnerCheck(context);
  const body = { client_name: 'JobsMetrix', language: 'en', country_codes: ['US'], user: { client_user_id: companyId + ':' + context.auth.uid } };
  const cur = (await bankRef(companyId).get()).data() || {};
  if (data && data.update && cur.accessTokenEnc) body.access_token = decryptSecret(cur.accessTokenEnc);   // re-login (update mode)
  else { body.products = ['transactions']; body.transactions = { days_requested: 90 }; }
  try { const r = await plaidPost('/link/token/create', body); return { linkToken: r.link_token, env: String(process.env.PLAID_ENV || 'sandbox').trim() }; }
  catch (e) { throw new functions.https.HttpsError('internal', e.message); }
});

exports.plaidExchange = functions.runWith({ secrets: PLAID_SECRETS, timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  const companyId = plaidOwnerCheck(context);
  if (!data || !data.publicToken) throw new functions.https.HttpsError('invalid-argument', 'Missing token.');
  try {
    const r = await plaidPost('/item/public_token/exchange', { public_token: String(data.publicToken) });
    await bankRef(companyId).set({ accessTokenEnc: encryptSecret(r.access_token), itemId: r.item_id, institution: (data.institution || ''), cursor: admin.firestore.FieldValue.delete(), connectedAt: Date.now(), connectedBy: context.auth.token.email || '', error: admin.firestore.FieldValue.delete() }, { merge: true });
    await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('bankReport').set({ connected: true, institution: data.institution || '', connectedAt: Date.now() }, { merge: true });
    return await pullBank(companyId);
  } catch (e) { throw new functions.https.HttpsError('internal', e.message); }
});

async function pullBank(companyId) {
  const ref = bankRef(companyId);
  const cur = (await ref.get()).data() || {};
  if (!cur.accessTokenEnc) return { ok: false, error: 'Bluevine is not connected yet.' };
  const access_token = decryptSecret(cur.accessTokenEnc);
  const db = admin.firestore();
  try {
    // 1) Live balances
    const bal = await plaidPost('/accounts/balance/get', { access_token });
    const accounts = (bal.accounts || []).map(a => ({ id: a.account_id, name: a.official_name || a.name || '', nick: a.name || '', mask: a.mask || '', type: a.subtype || a.type || '',
      current: a.balances.current, available: a.balances.available }));
    // 2) New/changed transactions since the last cursor
    let cursor = cur.cursor || null, more = true, added = 0, guard = 0;
    while (more && guard++ < 20) {
      const r = await plaidPost('/transactions/sync', cursor ? { access_token, cursor, count: 500 } : { access_token, count: 500 });
      const batch = db.batch(); let n = 0;
      for (const t of [...(r.added || []), ...(r.modified || [])]) {
        batch.set(ref.collection('txns').doc(t.transaction_id), {
          id: t.transaction_id, accountId: t.account_id, amount: t.amount,   // Plaid: positive = money OUT, negative = money IN
          date: t.date, authorizedDate: t.authorized_date || null, name: t.name || '', merchant: t.merchant_name || '',
          pending: !!t.pending, category: (t.personal_finance_category || {}).primary || '', detail: (t.personal_finance_category || {}).detailed || '',
          channel: t.payment_channel || '', updatedAt: Date.now(),
        }, { merge: true }); n++; added++;
        if (n >= 450) { await batch.commit(); n = 0; }
      }
      for (const t of (r.removed || [])) { batch.delete(ref.collection('txns').doc(t.transaction_id)); n++; }
      if (n) await batch.commit();
      cursor = r.next_cursor; more = !!r.has_more;
    }
    const now = Date.now();
    await ref.set({ cursor, accounts, pulledAt: now, error: admin.firestore.FieldValue.delete() }, { merge: true });
    // 3) Owner cash board: real Regular Checking balance from the bank
    const ocRef = db.collection('companies').doc(companyId).collection('settings').doc('ownerCash');
    const oc = (await ocRef.get()).data() || {};
    const match = String(oc.bankMatch || '3457');
    const chk = accounts.find(a => a.mask === match) || accounts.find(a => /check/i.test(a.type));
    const pretty = new Date(now).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const upd = { bankAccountsLive: accounts.map(a => ({ name: a.nick || a.name, mask: a.mask, balance: a.available != null ? a.available : a.current, current: a.current })), bankLiveAt: now, bankSyncError: admin.firestore.FieldValue.delete() };
    if (chk) {
      const b = Math.round(Number(chk.available != null ? chk.available : chk.current) * 100) / 100;
      Object.assign(upd, { checkingBalance: b, checkingBalanceDate: pretty, updatedBy: 'Bluevine (Plaid) ' + (chk.mask || ''), balanceHistory: admin.firestore.FieldValue.arrayUnion({ at: now, balance: b }) });
    }
    await ocRef.set(upd, { merge: true });
    return { ok: true, accounts, added, checking: chk ? chk.mask : null };
  } catch (e) {
    await ref.set({ error: e.message, errorCode: e.code || '', errorAt: Date.now() }, { merge: true });
    if (e.code === 'ITEM_LOGIN_REQUIRED') throw new Error('Bluevine needs you to sign in again (press "Reconnect Bluevine").');
    throw e;
  }
}

// Build the morning report for one company. `fromDay`..`toDay` are CT dates
// (YYYY-MM-DD). Monday covers Sat + Sun too.
async function buildBankReport(companyId, opts = {}) {
  const db = admin.firestore();
  const co = db.collection('companies').doc(companyId);
  const ref = bankRef(companyId);
  const bank = (await ref.get()).data() || {};
  const now = Date.now();
  const today = ctDay(now);
  const dow = new Date(today + 'T12:00:00Z').getUTCDay();
  const back = dow === 1 ? 2 : 1;   // Monday: Saturday + Sunday
  const fromDay = opts.fromDay || ctDay(Date.parse(today + 'T12:00:00Z') - back * 864e5);
  const toDay = opts.toDay || ctDay(Date.parse(today + 'T12:00:00Z') - 864e5);
  const accts = bank.accounts || [];
  const acctName = id => { const a = accts.find(x => x.id === id); return a ? (a.nick || a.name) + (a.mask ? ' ··' + a.mask : '') : 'Bluevine'; };
  const ownIds = new Set(accts.map(a => a.id));
  const tsnap = await ref.collection('txns').where('date', '>=', ctDay(Date.parse(fromDay + 'T12:00:00Z') - 10 * 864e5)).get();
  const all = tsnap.docs.map(d => d.data());
  const inRange = all.filter(t => t.date >= fromDay && t.date <= toDay);
  const pending = all.filter(t => t.pending && t.date > toDay);
  // A transfer between our own Bluevine accounts shows twice (out of one, into
  // the other) — that's a bucket move, not income or spending.
  const isTransfer = t => /TRANSFER/i.test(t.category) && inRange.some(o => o !== t && o.accountId !== t.accountId && Math.abs(o.amount + t.amount) < 0.01);
  const moves = inRange.filter(t => isTransfer(t) && t.amount > 0);
  const deposits = inRange.filter(t => t.amount < 0 && !isTransfer(t));
  const spends = inRange.filter(t => t.amount > 0 && !isTransfer(t));

  // Jobs, receipts, expenses and invoices to match against
  const CLOSED_OLD = ['Closed Lost'];
  const jobsSnap = await co.collection('jobs').get();
  const jobs = jobsSnap.docs.filter(d => d.id !== '_owner').map(d => ({ id: d.id, ...d.data() })).filter(j => !CLOSED_OLD.includes(j.status));
  const recent = j => !['Closed Completed', 'Closed Won', 'Closed', 'Paid', 'Completed'].includes(j.status) || l10Ms(j.updatedAt) > now - 45 * 864e5;
  const receipts = [], paid = [];
  await Promise.all(jobs.filter(recent).map(async j => {
    const jr = co.collection('jobs').doc(j.id);
    const label = j.jobNumber ? j.jobNumber + ' ' + (j.name || '') : (j.name || j.address || 'Job');
    const [r, e, inv, sp] = await Promise.all([jr.collection('receipts').get().catch(() => null), jr.collection('expenses').get().catch(() => null), jr.collection('invoices').get().catch(() => null), jr.collection('subcontractorPayments').get().catch(() => null)]);
    if (r) r.forEach(d => { const x = d.data(); receipts.push({ amt: Number(x.amount) || 0, day: ctDay(l10Ms(x.createdAt) || 0), vendor: x.vendor || '', job: label, kind: 'receipt' }); });
    if (e) e.forEach(d => { const x = d.data(); receipts.push({ amt: Number(x.amount) || 0, day: x.date || ctDay(l10Ms(x.createdAt) || 0), vendor: x.vendor || x.description || '', job: label, kind: 'expense' }); });
    if (sp) sp.forEach(d => { const x = d.data(); receipts.push({ amt: Number(x.amount) || 0, day: x.date || x.paidDate || ctDay(l10Ms(x.createdAt) || 0), vendor: x.contractorName || x.payee || 'Subcontractor', job: label, kind: 'sub payment' }); });
    if (inv) inv.forEach(d => { const x = d.data(); if (Number(x.amtPaid) > 0) paid.push({ amt: Number(x.amtPaid) || 0, day: x.paidDate || '', num: x.number || '', job: label, customer: j.customerName || j.name || '' }); });
  }));
  const dayDiff = (a, b) => Math.abs(Date.parse(a + 'T12:00:00Z') - Date.parse(b + 'T12:00:00Z')) / 864e5;
  const usedR = new Set();
  const spendRows = spends.map(t => {
    const i = receipts.findIndex((r, k) => !usedR.has(k) && Math.abs(r.amt - t.amount) <= 0.5 && r.day && dayDiff(r.day, t.date) <= 7);
    if (i >= 0) usedR.add(i);
    return { t, match: i >= 0 ? receipts[i] : null };
  });
  const usedP = new Set();
  const depRows = deposits.map(t => {
    const amt = -t.amount;
    // QuickBooks Payments deposits arrive a day or two later, a few % less (fees).
    const i = paid.findIndex((p, k) => !usedP.has(k) && p.day && dayDiff(p.day, t.date) <= 6 && amt <= p.amt + 0.5 && amt >= p.amt * 0.95);
    if (i >= 0) usedP.add(i);
    return { t, amt, match: i >= 0 ? paid[i] : null };
  });

  // Bucket transfers still owed (the to-dos the app already makes per payment)
  const todoSnap = await co.collection('todos').where('source', '==', 'bucket_transfer').get().catch(() => null);
  const owed = (todoSnap ? todoSnap.docs.map(d => d.data()) : []).filter(t => !t.done);
  const owedByBucket = {}; let owedTotal = 0;
  owed.forEach(t => { Object.entries(t.bucketParts || {}).forEach(([k, v]) => { owedByBucket[k] = (owedByBucket[k] || 0) + (Number(v) || 0); }); owedTotal += Number(t.bucketMoveTotal) || 0; });
  const BL = { overhead: 'Overhead', payroll: 'Payroll', marketing: 'Marketing', taxes: 'Taxes', retained: 'Retained Earnings' };

  const totIn = depRows.reduce((a, r) => a + r.amt, 0);
  const totOut = spends.reduce((a, t) => a + t.amount, 0);
  const missing = spendRows.filter(r => !r.match);
  const rangeLbl = fromDay === toDay ? new Date(fromDay + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' })
    : new Date(fromDay + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) + ' – ' + new Date(toDay + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

  const esc2 = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const h2 = s => `<h3 style="font:700 15px system-ui,sans-serif;margin:22px 0 8px;color:#111">${s}</h3>`;
  const row = (l, r, c, sub) => `<tr><td style="padding:7px 8px;border-top:1px solid #eee;font-size:13px">${l}${sub ? `<div style="font-size:11px;color:#6b7280">${sub}</div>` : ''}</td><td style="padding:7px 8px;border-top:1px solid #eee;text-align:right;font-size:13px;font-variant-numeric:tabular-nums;white-space:nowrap;${c ? 'color:' + c + ';font-weight:700' : ''}">${r}</td></tr>`;
  const table = rows => `<table style="width:100%;border-collapse:collapse">${rows.join('')}</table>`;
  let html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px;color:#111">
  <div style="font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:.06em">Bluevine · ${esc2(rangeLbl)}</div>
  <h2 style="margin:4px 0 2px;font-size:20px">Money in ${$f(totIn)} · Money out ${$f(totOut)}</h2>`;
  html += h2('Bank balances right now');
  html += accts.length ? table(accts.map(a => row(esc2((a.nick || a.name) + (a.mask ? ' ··' + a.mask : '')), $f(a.available != null ? a.available : a.current), null, a.available != null && a.current != null && Math.abs(a.available - a.current) > 0.5 ? 'Ledger ' + $f(a.current) + ' (some still pending)' : ''))) : '<p style="font-size:13px;color:#6b7280">No balances yet.</p>';
  html += h2(`Deposits (${depRows.length})`);
  html += depRows.length ? table(depRows.map(r => row(esc2(r.t.name || r.t.merchant || 'Deposit') + (r.t.pending ? ' <i style="color:#f59e0b">pending</i>' : ''), $f(r.amt), '#16a34a',
    r.match ? '✓ ' + esc2(r.match.job) + (r.match.num ? ' · Invoice ' + esc2(r.match.num) : '') + (r.amt < r.match.amt - 0.5 ? ' · ' + $f(r.match.amt - r.amt) + ' card/processing fee' : '') : '⚠ Not matched to a paid invoice in JobsMetrix — mark it paid or tell me what it is · ' + esc2(acctName(r.t.accountId))))) : '<p style="font-size:13px;color:#6b7280">None.</p>';
  html += h2(`Spending (${spendRows.length}) — ${missing.length ? `<span style="color:#dc2626">${missing.length} missing a receipt</span>` : '<span style="color:#16a34a">all matched</span>'}`);
  html += spendRows.length ? table(spendRows.sort((a, b) => (a.match ? 1 : 0) - (b.match ? 1 : 0) || b.t.amount - a.t.amount).map(r => row(esc2(r.t.merchant || r.t.name || 'Payment') + (r.t.pending ? ' <i style="color:#f59e0b">pending</i>' : ''), $f(r.t.amount), r.match ? null : '#dc2626',
    r.match ? '✓ ' + esc2(r.match.kind) + ' on ' + esc2(r.match.job) + (r.match.vendor ? ' (' + esc2(r.match.vendor) + ')' : '') : '⚠ No receipt in JobsMetrix yet · ' + esc2(r.t.date) + ' · ' + esc2(acctName(r.t.accountId))))) : '<p style="font-size:13px;color:#6b7280">None.</p>';
  html += h2('Bucket transfers to make');
  if (owed.length) {
    html += `<p style="font-size:13px;margin:0 0 6px">Move <b>${$f(owedTotal)}</b> out of Regular Checking (${owed.length} payment${owed.length === 1 ? '' : 's'} not moved yet):</p>`;
    html += table(Object.entries(owedByBucket).filter(([, v]) => v >= 0.01).map(([k, v]) => row('→ ' + esc2(BL[k] || k), $f(v), '#111')));
    html += `<p style="font-size:11px;color:#6b7280">Check them off in JobsMetrix To-dos once moved.</p>`;
  } else html += '<p style="font-size:13px;color:#16a34a">All caught up — nothing waiting to move.</p>';
  if (moves.length) html += `<p style="font-size:12px;color:#6b7280;margin-top:6px">Moves already made: ${moves.map(t => $f(t.amount) + ' from ' + esc2(acctName(t.accountId))).join(', ')}.</p>`;
  if (pending.length) html += `<p style="font-size:12px;color:#6b7280">${pending.length} newer transaction${pending.length === 1 ? '' : 's'} still pending; they'll show tomorrow.</p>`;
  if (bank.error) html += `<p style="font-size:12px;color:#dc2626">Bank connection problem: ${esc2(bank.error)}</p>`;
  html += `<p style="font-size:11px;color:#9ca3af;margin-top:24px">Read-only from Bluevine through Plaid · pulled ${esc2(new Date(bank.pulledAt || now).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))} CT · JobsMetrix</p></div>`;
  const summary = { fromDay, toDay, totIn, totOut, deposits: depRows.length, spends: spendRows.length, missingReceipts: missing.length, unmatchedDeposits: depRows.filter(r => !r.match).length, bucketOwed: owedTotal };
  await co.collection('jobs').doc('_owner').collection('bankReports').doc(toDay).set({ html, summary, builtAt: now }).catch(() => {});
  return { html, summary, subject: `Bluevine ${rangeLbl}: in ${$f(totIn)}, out ${$f(totOut)}${missing.length ? ` · ${missing.length} missing receipt${missing.length === 1 ? '' : 's'}` : ''}${owedTotal >= 1 ? ` · move ${$f(owedTotal)}` : ''}` };
}

async function bankReportRecipients(companyId) {
  const db = admin.firestore();
  const s = await db.collection('companies').doc(companyId).collection('settings').doc('bankReport').get().catch(() => null);
  const d = s && s.exists ? s.data() : {};
  if (Array.isArray(d.to) && d.to.length) return d.to;
  const r = await hatRouting(db, companyId);
  return [...new Set(['travis@7pillarsgroup.org', r.office].filter(Boolean))];
}
async function sendBankReport(companyId, rep) {
  const to = await bankReportRecipients(companyId);
  for (const email of to) {
    await sendBrandedEmail(companyId, { to: email, subject: rep.subject, bodyHtml: rep.html, bodyText: rep.subject, docType: 'bank_report', sentBy: 'JobsMetrix' }).catch(e => console.warn('bank report email', email, e.message));
  }
  return to;
}

exports.bankMorningReport = functions.runWith({ secrets: PLAID_SECRETS, timeoutSeconds: 300, memory: '512MB' }).pubsub
  .schedule('30 6 * * 1-6').timeZone('America/Chicago').onRun(async () => {
    const snap = await admin.firestore().collection('bankData').get();
    for (const d of snap.docs) {
      const companyId = d.id;
      const s = await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('bankReport').get().catch(() => null);
      if (!s || !s.exists || s.data().enabled !== true) continue;
      try { await pullBank(companyId); } catch (e) { console.warn('bank pull', companyId, e.message); }
      try { await sendBankReport(companyId, await buildBankReport(companyId)); } catch (e) { console.warn('bank report', companyId, e.message); }
    }
    return null;
  });

// Owner-only: pull now, build/see the report, optionally email it.
exports.bankNow = functions.runWith({ secrets: PLAID_SECRETS, timeoutSeconds: 300, memory: '512MB' }).https.onCall(async (data, context) => {
  const companyId = plaidOwnerCheck(context);
  data = data || {};
  try {
    if (data.action === 'status') {
      const b = (await bankRef(companyId).get()).data() || {};
      const s = (await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('bankReport').get()).data() || {};
      return { connected: !!b.accessTokenEnc, institution: b.institution || '', accounts: b.accounts || [], pulledAt: b.pulledAt || null, error: b.error || '', enabled: s.enabled === true, to: await bankReportRecipients(companyId) };
    }
    if (data.action === 'enable') {
      await admin.firestore().collection('companies').doc(companyId).collection('settings').doc('bankReport').set({ enabled: !!data.on, setBy: context.auth.token.email || '', setAt: Date.now() }, { merge: true });
      return { enabled: !!data.on };
    }
    if (data.action === 'pull') return await pullBank(companyId);
    if (data.action === 'report') {
      if (data.pull) await pullBank(companyId).catch(e => console.warn(e.message));
      const rep = await buildBankReport(companyId, { fromDay: data.fromDay, toDay: data.toDay });
      const sentTo = data.email ? await sendBankReport(companyId, rep) : [];
      return { html: rep.html, summary: rep.summary, subject: rep.subject, sentTo };
    }
    if (data.action === 'disconnect') {
      const b = (await bankRef(companyId).get()).data() || {};
      if (b.accessTokenEnc) await plaidPost('/item/remove', { access_token: decryptSecret(b.accessTokenEnc) }).catch(() => {});
      await bankRef(companyId).set({ accessTokenEnc: admin.firestore.FieldValue.delete(), cursor: admin.firestore.FieldValue.delete(), disconnectedAt: Date.now() }, { merge: true });
      return { ok: true };
    }
    throw new Error('Unknown action');
  } catch (e) { throw new functions.https.HttpsError('internal', e.message); }
});

// ═══════════════════════════════════════════════════════════════════════
// JOBRI_V1 (Travis 12/11/26): in-app helper. Crew (and everyone else) ask
// how to do something in JobsMetrix; JOBRI answers step by step from
// functions/jobri-guide.md only, in the language they asked in. 60
// questions per person per day. Every question is logged so Travis can
// see what people get stuck on.
// ═══════════════════════════════════════════════════════════════════════
const JOBRI_GUIDE = (() => { try { return require('fs').readFileSync(require('path').join(__dirname, 'jobri-guide.md'), 'utf8'); } catch (e) { return ''; } })();
exports.jobriAsk = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 60, memory: '256MB' }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const companyId = context.auth.token.companyId;
  if (!companyId) throw new functions.https.HttpsError('permission-denied', 'No company on this account.');
  const role = String(context.auth.token.role || 'Team member');
  const question = String((data && data.question) || '').trim().slice(0, 800);
  if (!question) throw new functions.https.HttpsError('invalid-argument', 'Ask a question.');
  const history = Array.isArray(data && data.history) ? data.history.slice(-6).filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string').map(m => ({ role: m.role, content: m.text.slice(0, 1500) })) : [];
  const db = admin.firestore();
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const useRef = db.collection('companies').doc(companyId).collection('jobriUsage').doc(context.auth.uid + '_' + day);
  const used = await db.runTransaction(async tx => { const s = await tx.get(useRef); const n = (s.exists ? s.data().n : 0) + 1; tx.set(useRef, { n, day, uid: context.auth.uid }, { merge: true }); return n; });
  if (used > 60) throw new functions.https.HttpsError('resource-exhausted', 'JOBRI has answered 60 questions for you today. Ask the office, or try again tomorrow.');
  const crew = /field technician|team lead/i.test(role);
  const cat = Array.isArray(data && data.catalog) ? data.catalog.slice(0, 30).map(c => ({ name: String(c.name || '').slice(0, 140), trade: String(c.trade || '').slice(0, 40), unit: String(c.unit || '').slice(0, 12), price: crew ? null : (typeof c.price === 'number' ? c.price : null), labor: !!c.laborIncluded, includes: String(c.includes || '').slice(0, 160) })) : [];
  const catText = cat.length ? cat.map(c => `- ${c.name} (${c.trade}${c.unit ? ', per ' + c.unit : ''}${c.price != null ? ', customer price $' + c.price.toFixed(2) + (c.labor ? ' incl. install labor' : '') : ''}${c.includes ? '; includes: ' + c.includes : ''})`).join('\n') : '(no matching catalog items)';
  // JOBRI_TENANT_V1 (Travis 12/16/26): licensed companies (NWI...) get their own
  // company name and their own people in "Who to ask", and JOBRI is told which
  // JTXD-only features they don't have.
  let companyLabel = 'JTXD Contracting', tenantNote = '';
  if (companyId !== JTXD_COMPANY_ID) {
    try {
      const cs = await db.collection('companies').doc(companyId).get();
      const cd = cs.exists ? cs.data() : {};
      companyLabel = cd.name || cd.companyName || 'your company';
      const ts = await db.collection('companies').doc(companyId).collection('team').get();
      const who = r => ts.docs.map(d => d.data()).filter(m => m.active !== false && !m.platformAdmin && r.test(String(m.role || ''))).map(m => m.name || m.email).filter(Boolean);
      const own = who(/owner|full access/i), office = who(/office/i), pm = who(/project manager|superintendent/i);
      tenantNote = `

THIS COMPANY: ${companyLabel}. The guide was written for JTXD Contracting; for this company these overrides win:
- Never mention JTXD, Julia, Travis, Jason, Shane or Kyle. Use these people instead. Office: ${office.join(', ') || 'the office'}. Owner: ${own.join(', ') || 'the owner'}.${pm.length ? ' Project manager: ' + pm.join(', ') + '.' : ''}
- Who to ask: app use, accounts, receipts, time corrections, pay questions → the office (${office[0] || 'the office'}). Job questions on site → your team lead${pm.length ? ' or ' + pm[0] : ''}. Anything else → ${own[0] || 'the owner'}.
- This company does NOT have: Quick Capture / Inbox, Maintenance, Senior Care, ScopeWalk, Job Standards lines or the Go/No-Go line, the Owner Portal, Financial Snapshot, in-app Messages, or tiered bundles. If asked about one, say it isn't turned on for ${companyLabel} and to ask the owner.
- Estimates use this company's own Cost Catalog in Smart Add. Xactimate import is available on the Estimate tab.
- Company purchase rules in the guide (who may buy outside a job) are JTXD's: for this company, say to ask the office.`;
    } catch (e) { console.warn('jobri tenant', e.message); companyLabel = 'your company'; }
  }
  const system = `You are JOBRI, the built-in helper inside JobsMetrix, the app ${companyLabel} uses to run its jobs. You help people learn how to do things in the app.

Rules:
- Answer ONLY from the guide below. Never invent a button, screen, menu item or feature. If the guide doesn't cover it, say you're not sure and tell them who to ask (from "Who to ask").
- Give short, plain, step-by-step answers: numbered steps, one action per step, using the exact button names from the guide. No long intros. Keep most answers under 120 words.
- Reply in the same language the person writes in. If they write in Spanish, write fully natural Spanish (use "Toca", never "Tap"); keep the app's button names in quotes as written in the guide.
- Plain text only: no markdown headings (#). Bold with **like this** is fine for button names.
- The person asking is: ${role}.${crew ? ' They are field crew: only describe what crew can see (Home, Notes, Messages, Jobs, To-Dos, Daily Logs, Calendar, Time and the job tabs listed for crew). For money, pay amounts, pricing, estimates, invoices or anything office-only, tell them to ask the office (Julia).' : ''}
- Product and option questions (what countertops, flooring, doors, toilets... do we offer): answer ONLY from CATALOG MATCHES below, which come from the company's cost catalog. List the options plainly (group similar ones, up to about 10). Lines marked "bundle" are the Smart Add Good / Better / Best packages. Include prices only if they are given below. If nothing relevant is listed, say the catalog doesn't have it and to ask the office. Never invent products or prices. To add one to an estimate, office staff use Smart Add on the job's Estimate tab.
- Only help with using JobsMetrix, the company catalog and the crew rules in the guide. For anything else (personal, legal, pay disputes, other apps), politely say you only help with JobsMetrix and point them to the right person.
- Be friendly and encouraging, like a helpful teammate.

GUIDE:
${JOBRI_GUIDE}${tenantNote}

CATALOG MATCHES (from the company cost catalog, for this question):
${catText}`;
  let answer = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 700, system, messages: [...history, { role: 'user', content: question }] }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
    answer = (j.content || []).map(b => b.text || '').join('').trim();
  } catch (e) {
    console.error('jobriAsk', e.message);
    throw new functions.https.HttpsError('internal', 'JOBRI is having trouble right now. Try again in a minute, or ask the office.');
  }
  db.collection('companies').doc(companyId).collection('jobriLog').add({
    uid: context.auth.uid, email: context.auth.token.email || '', role, question, answer, day,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }).catch(() => {});
  return { answer };
});

// ═══════════════════════════════════════════════════════════════════════
// RECEIPT_AUDIT_V1 (Travis 12/12/26): every job receipt uploaded at JTXD is
// read by AI -- each line item, qty, price -- and checked against that job's
// estimate (on the estimate / not on it / not job material). Results live in
// the top-level receiptAudit/ collection, which Firestore rules don't open to
// any app user; only Travis reads them, through receiptAudit() below.
// ═══════════════════════════════════════════════════════════════════════
const RA_OWNER = 'travis@7pillarsgroup.org';
const RA_BUCKETS = ['Plumbing', 'Electrical', 'Framing & lumber', 'Drywall', 'Paint', 'Flooring & tile', 'Doors, trim & hardware', 'Cabinets & counters', 'Fixtures & appliances', 'Roofing & exterior', 'Fasteners & general supplies', 'Demo & cleanup', 'Not job material'];
const RA_COMPANY = 'mtOiSAzppjVbxKdHRJBH';
async function raEstimateMaterials(cid, jobId) {
  const db = admin.firestore();
  const job = db.collection('companies').doc(cid).collection('jobs').doc(jobId);
  const out = [];
  const take = s => s.forEach(d => { const v = d.data(); if (v.costType === 'Labor' || v.isFee) return; out.push({ desc: String(v.desc || v.name || '').slice(0, 90), qty: Number(v.qty) || 1, unit: v.unit || '', unitCost: Number(v.unitCost) || 0 }); });
  const groups = await job.collection('estimateGroups').get();
  for (const g of groups.docs) {
    take(await g.ref.collection('items').get());
    for (const sg of (await g.ref.collection('subgroups').get()).docs) {
      take(await sg.ref.collection('items').get());
      for (const ss of (await sg.ref.collection('subgroups').get()).docs) take(await ss.ref.collection('items').get());
    }
  }
  return out.filter(x => x.desc).slice(0, 160);
}
async function raAuditReceipt(cid, jobId, rid, rc) {
  const db = admin.firestore();
  const ref = db.collection('receiptAudit').doc(cid).collection('receipts').doc(rid);
  if (!rc || !rc.photoPath) { await ref.set({ jobId, receiptId: rid, v: 2, status: 'no_photo', createdAt: admin.firestore.FieldValue.serverTimestamp() }); return; }
  const [buf] = await admin.storage().bucket().file(rc.photoPath).download();
  const isPdf = !!rc.isPdf || /\.pdf$/i.test(rc.photoPath);
  const mats = await raEstimateMaterials(cid, jobId).catch(() => []);
  const jobSnap = await db.collection('companies').doc(cid).collection('jobs').doc(jobId).get();
  const job = jobSnap.exists ? jobSnap.data() : {};
  const media = isPdf ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } }
    : { type: 'image', source: { type: 'base64', media_type: /\.png$/i.test(rc.photoPath) ? 'image/png' : 'image/jpeg', data: buf.toString('base64') } };
  const prompt = `This is a store receipt a construction crew member uploaded for a remodeling job (${job.address || job.name || 'job'}). They entered total $${rc.amount}${rc.vendor ? ' at ' + rc.vendor : ''}${rc.note ? ', note: "' + rc.note + '"' : ''}.

The job's estimate includes these MATERIAL lines (description, qty, unit, our cost each):
${mats.length ? mats.map(m => `- ${m.desc} | ${m.qty} ${m.unit} | $${m.unitCost}`).join('\n') : '(no estimate material lines found)'}

Read every purchased line on the receipt and return ONLY JSON, no other text:
{"vendor":"","store":"","date":"YYYY-MM-DD","subtotal":0,"tax":0,"total":0,"lines":[{"desc":"what the item is in plain words","sku":"","qty":1,"unitPrice":0,"amount":0,"size":"big | small","bucket":"one of: ${RA_BUCKETS.join(', ')}","match":"for big items only: the estimate line it is, copied exactly, or empty","status":"on_estimate | small | not_on_estimate | not_job_material","note":"short reason"}],"readable":true}

size rules:
- big: an item a contractor would list on its own line of an estimate: fixtures (faucets, toilets, vanities, mirrors, lights, fans), doors, windows, flooring, tile, cabinets, countertops, appliances, water heaters, tubs/showers/surrounds, sheets of drywall or plywood in quantity, roofing bundles, anything $40 or more each.
- small: fasteners, screws, nails, anchors, fittings, connectors, wire nuts, small wire/pipe pieces, caulk, adhesive, tape, mud, sandpaper, blades, small lumber pieces, paint sundries -- the little stuff an estimator can't list piece by piece.
status rules:
- big item that matches an estimate line: on_estimate (fill match).
- small item used to build the job: small (no match needed; just the right bucket).
- big item that is real job material but matches nothing on the estimate: not_on_estimate (possible missed line, change order, or another job's material).
- tools, equipment, food/drinks, fuel, personal items, anything not built into the job: not_job_material (bucket "Not job material").
unitPrice = the price of ONE unit before tax; qty = how many. Returns/refunds: negative amounts. If the photo is unreadable set readable false and lines [].`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 8000, messages: [{ role: 'user', content: [media, { type: 'text', text: prompt }] }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
  const txt = (j.content || []).map(b => b.text || '').join('');
  let parsed = null; try { parsed = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)); } catch (e) {}
  if (!parsed) { await ref.set({ jobId, receiptId: rid, v: 2, v2b: true, status: 'unreadable', raw: txt.slice(0, 2000), createdAt: admin.firestore.FieldValue.serverTimestamp() }); return; }
  const lines = (parsed.lines || []).slice(0, 80).map(l => ({ desc: String(l.desc || '').slice(0, 120), sku: String(l.sku || '').slice(0, 30), qty: Number(l.qty) || 1, unitPrice: Number(l.unitPrice) || 0, amount: Number(l.amount) || 0, match: String(l.match || '').slice(0, 120), status: ['on_estimate', 'small', 'not_on_estimate', 'not_job_material'].includes(l.status) ? l.status : (l.status === 'supply' ? 'small' : 'not_on_estimate'), size: l.size === 'big' ? 'big' : 'small', bucket: RA_BUCKETS.includes(l.bucket) ? l.bucket : 'Fasteners & general supplies', note: String(l.note || '').slice(0, 140) }));
  // UNDERPRICED_V1: what we paid vs what the estimate priced it at (our cost each).
  const norm = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
  lines.forEach(l => {
    if (l.status !== 'on_estimate' || !l.match || l.amount <= 0) return;
    const m = mats.find(x => norm(x.desc) === norm(l.match)) || mats.find(x => norm(x.desc).includes(norm(l.match)) || norm(l.match).includes(norm(x.desc)));
    if (!m || !m.unitCost) return;
    const paidEach = l.unitPrice || (l.amount / (l.qty || 1));
    l.estUnitCost = m.unitCost; l.paidEach = Math.round(paidEach * 100) / 100;
    l.priceGap = Math.round((paidEach - m.unitCost) * 100) / 100;
    // Estimate lines priced per sq ft / LF (paint, drywall, base) can't be compared to a gallon or a pack.
    const perArea = /sq\s*ft|sqft|\blf\b|lin/i.test(m.unit || '') || /per sq|\/sqft|per lf/i.test(m.desc || '');
    l.unitMismatch = perArea || paidEach > m.unitCost * 4;
    l.underpriced = !l.unitMismatch && paidEach > m.unitCost * 1.02 && paidEach - m.unitCost >= 1;
  });
  const total = Number(parsed.total) || 0;
  await ref.set({
    jobId, receiptId: rid, v: 2, status: parsed.readable === false ? 'unreadable' : 'done',
    vendor: String(parsed.vendor || rc.vendor || '').slice(0, 60), store: String(parsed.store || '').slice(0, 80), date: String(parsed.date || rc.date || '').slice(0, 10),
    subtotal: Number(parsed.subtotal) || 0, tax: Number(parsed.tax) || 0, total, enteredAmount: Number(rc.amount) || 0,
    totalMismatch: total && Math.abs(Math.abs(total) - Math.abs(Number(rc.amount) || 0)) > 0.5,
    lines, flagged: lines.filter(l => l.status === 'not_on_estimate' || l.status === 'not_job_material' || l.underpriced).length,
    underpriced: lines.filter(l => l.underpriced).length,
    uploadedByName: rc.uploadedByName || '', jobNumber: job.jobNumber || '', jobName: job.address || job.name || '',
    receiptCreatedAt: rc.createdAt || null, createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}
exports.receiptAuditOnCreate = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 120, memory: '512MB' })
  .firestore.document('companies/{cid}/jobs/{jobId}/receipts/{rid}').onCreate(async (snap, ctx) => {
    if (ctx.params.cid !== RA_COMPANY || String(ctx.params.jobId).startsWith('_')) return;
    try { await raAuditReceipt(ctx.params.cid, ctx.params.jobId, ctx.params.rid, snap.data()); }
    catch (e) { console.error('receiptAudit', e.message); await admin.firestore().collection('receiptAudit').doc(ctx.params.cid).collection('receipts').doc(ctx.params.rid).set({ jobId: ctx.params.jobId, receiptId: ctx.params.rid, status: 'error', error: e.message.slice(0, 300), createdAt: admin.firestore.FieldValue.serverTimestamp() }); }
  });
// Estimate material lines sorted into the same buckets, big vs small (cached per job).
async function raEstimateBuckets(cid, jobId) {
  const mats = await raEstimateMaterials(cid, jobId).catch(() => []);
  if (!mats.length) return [];
  const key = require('crypto').createHash('md5').update(mats.map(m => m.desc + '|' + m.qty + '|' + m.unitCost).join('~')).digest('hex');
  const cref = admin.firestore().collection('receiptAudit').doc(cid).collection('jobs').doc(jobId);
  const c = await cref.get();
  if (c.exists && c.data().key === key) return c.data().lines || [];
  let cls = [];
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 3000, messages: [{ role: 'user', content: `Sort each remodeling estimate material line into a bucket and size. Buckets: ${RA_BUCKETS.slice(0, -1).join(', ')}. size "big" = a fixture/finish/item listed on its own (faucet, vanity, mirror, toilet, door, window, flooring, tile, cabinet, countertop, appliance, light, water heater, tub/surround, or $40+ each); "small" = fasteners, fittings, wire, caulk, tape, mud, sundries, small supplies.\nReturn ONLY JSON: [{"i":0,"bucket":"...","size":"big|small"}]\n\n` + mats.map((m, i) => `${i}. ${m.desc} | ${m.qty} ${m.unit} | $${m.unitCost}`).join('\n') }] }) });
    const j = await r.json(); const t = (j.content || []).map(b => b.text || '').join('');
    cls = JSON.parse(t.slice(t.indexOf('['), t.lastIndexOf(']') + 1));
  } catch (e) { cls = []; }
  const lines = mats.map((m, i) => { const k = cls.find(x => x.i === i) || {}; return { ...m, bucket: RA_BUCKETS.includes(k.bucket) ? k.bucket : 'Fasteners & general supplies', size: k.size === 'big' ? 'big' : (m.unitCost >= 40 ? 'big' : 'small') }; });
  await cref.set({ key, lines, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  return lines;
}
// Travis only: list audits (all recent, or one job) and read older receipts.
exports.receiptAudit = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 300, memory: '512MB' }).https.onCall(async (data, context) => {
  if (!context.auth || String(context.auth.token.email || '').toLowerCase() !== RA_OWNER) throw new functions.https.HttpsError('permission-denied', 'Not available.');
  const cid = RA_COMPANY, db = admin.firestore();
  const col = db.collection('receiptAudit').doc(cid).collection('receipts');
  const action = (data && data.action) || 'list';
  if (action === 'run') {
    // Read receipts that have no audit yet (newest first), a few per call.
    const since = Math.min(Number(data.sinceDays) || 75, 400);
    const cutoff = admin.firestore.Timestamp.fromMillis(Date.now() - since * 864e5);
    const jobs = await db.collection('companies').doc(cid).collection('jobs').select().get();
    const docs = [];
    const only = Array.isArray(data.jobIds) && data.jobIds.length ? new Set(data.jobIds) : null;
    for (const jd of jobs.docs) {
      if (jd.id.startsWith('_') || (only && !only.has(jd.id))) continue;
      const rs = await jd.ref.collection('receipts').where('createdAt', '>=', cutoff).get().catch(() => null);
      if (rs) rs.forEach(d => docs.push(d));
    }
    docs.sort((a, b) => ((b.data().createdAt || {}).seconds || 0) - ((a.data().createdAt || {}).seconds || 0));
    const have = new Set((await col.get()).docs.filter(d => !(data.redo && d.data().v !== 2) && !(data.retryBad && ['unreadable', 'error'].includes(d.data().status) && d.data().v2b !== true)).map(d => d.id));
    const todo = docs.filter(d => !have.has(d.id)).slice(0, Number(data.batch) || 8);
    let done = 0;
    for (const d of todo) { const jobId = d.ref.parent.parent.id; try { await raAuditReceipt(cid, jobId, d.id, d.data()); done++; } catch (e) { await col.doc(d.id).set({ jobId, receiptId: d.id, v: 2, status: 'error', error: String(e.message).slice(0, 300), createdAt: admin.firestore.FieldValue.serverTimestamp() }); } }
    return { done, remaining: Math.max(0, docs.filter(d => !have.has(d.id)).length - todo.length), total: docs.length };
  }
  let q = col;
  if (data && data.jobId) q = q.where('jobId', '==', data.jobId);
  const s = await q.get();
  const items = s.docs.map(d => { const v = d.data(); return { id: d.id, ...v, createdAt: v.createdAt && v.createdAt.toMillis ? v.createdAt.toMillis() : 0, receiptCreatedAt: v.receiptCreatedAt && v.receiptCreatedAt.toMillis ? v.receiptCreatedAt.toMillis() : 0 }; });
  let estimate = null;
  if (data && data.jobId) estimate = await raEstimateBuckets(cid, data.jobId).catch(() => []);
  return { items, estimate };
});

// ═══════════════════════════════════════════════════════════════════════
// QUICK_CAPTURE_V1 (Travis 12/13/26): the "screenshot + talk" inbox.
// Anyone (Jason first) drops in screenshots of a text/email plus a short
// voice-dictated note. This trigger reads them with AI, matches the right
// job (or lead), and files it: a job note + to-dos, plus a to-do back to
// the sender listing anything only they know. Low-confidence matches wait
// in the Quick Capture inbox for someone to pick the job.
// Data: companies/{cid}/jobs/_inbox/captures/{id}
// Photos: companies/{cid}/jobs/_inbox/photos/{file} (existing photo rule)
// ═══════════════════════════════════════════════════════════════════════
const QC_CONFIDENT = 0.75;
const QC_CLOSED = ['Complete', 'Closed Completed', 'Closed Lost'];
const qcLabel = j => { const parts = [j.jobNumber, j.client || j.name, j.address].filter(Boolean); return parts.filter((x, i) => parts.indexOf(x) === i).join(' · '); };
// QC_LEADS_V1 (12/14/26): sales lives in Leads until the deposit is paid. A capture about a
// lead (or a brand-new hipshot property) goes on the lead: photos, a note, and the next step.
async function qcFileToLead(db, cid, cap, capRef, leadId, ai, isNew) {
  const leads = db.collection('companies').doc(cid).collection('leads');
  const ref = leadId ? leads.doc(leadId) : leads.doc();
  const now = Date.now();
  const act = { type: ai.hipshot ? 'hipshot' : 'note', note: ('Quick Capture' + (cap.senderName ? ' from ' + cap.senderName : '') + ': ' + (ai.note || ai.summary || '')).slice(0, 1500), at: now, by: (cap.senderEmail || 'auto').toLowerCase() };
  const urls = (cap.photoUrls || []).slice(0, 500);
  const vids = (cap.videos || []).filter(v => v && v.url).map(v => v.url).slice(0, 50);
  const nextStep = (ai.todos && ai.todos[0] && String(ai.todos[0].text || '').slice(0, 200)) || (ai.hipshot ? 'Give the investor a hipshot range' : 'Follow up');
  const tomorrow = new Date(now + 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  if (isNew) {
    await ref.set({
      name: ai.contact.name || ai.contact.address, phone: ai.contact.phone || '', email: ai.contact.email || '', address: ai.contact.address || '',
      source: 'Quick Capture', type: 'Investor flip', owner: (cap.senderEmail || '').toLowerCase(),
      stage: ai.hipshotHigh ? 'hipshot' : 'new', stageChangedAt: now, createdMs: now, createdBy: 'auto',
      hipLow: ai.hipshotLow || 0, hipHigh: ai.hipshotHigh || 0, hipSentDate: ai.hipshotHigh ? new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) : '',
      value: 0, notes: ai.summary || '', nextStep, nextDue: tomorrow, photoUrls: urls, videoUrls: vids, captureIds: [capRef.id],
      files: (cap.files || []).filter(f => f && f.url).map(f => ({ name: f.name || 'File', url: f.url, type: f.type || '', size: Number(f.size) || 0 })).slice(0, 50),
      activity: [act], companyId: cid,
    });
  } else {
    const upd = { photoUrls: admin.firestore.FieldValue.arrayUnion(...urls), captureIds: admin.firestore.FieldValue.arrayUnion(capRef.id),
      activity: admin.firestore.FieldValue.arrayUnion(act), lastTouchMs: now, companyId: cid };
    if (!urls.length) delete upd.photoUrls;
    const lf = (cap.files || []).filter(f => f && f.url).map(f => ({ name: f.name || 'File', url: f.url, type: f.type || '', size: Number(f.size) || 0 })).slice(0, 50);
    if (lf.length) upd.files = admin.firestore.FieldValue.arrayUnion(...lf);
    if (vids.length) upd.videoUrls = admin.firestore.FieldValue.arrayUnion(...vids);
    const cur = (await ref.get()).data() || {};
    if (ai.hipshotHigh && !cur.hipHigh) Object.assign(upd, { hipLow: ai.hipshotLow || 0, hipHigh: ai.hipshotHigh, hipSentDate: new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) });
    if (ai.hipshotHigh && ['new', 'attempted', 'contacted', 'appt'].includes(cur.stage)) Object.assign(upd, { stage: 'hipshot', stageChangedAt: now });
    if (!cur.nextStep || !cur.nextDue) Object.assign(upd, { nextStep, nextDue: tomorrow });
    await ref.update(upd);
  }
  const name = isNew ? (ai.contact.name || ai.contact.address) : ((await ref.get()).data() || {}).name || 'lead';
  return capRef.update({ status: 'filed', leadId: ref.id, leadName: name, jobLabel: '🎯 Lead: ' + name, filedTo: 'lead' });
}

async function qcAddPhotosToJob(db, cid, cap, capId, jobId, job) {
  const urls = cap.photoUrls || [];
  const vids = (cap.videos || []).filter(v => v && v.url);
  const docs = db.collection('companies').doc(cid).collection('documents');
  const ids = [];
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  for (let i = 0; i < urls.length; i += 400) {
    const batch = db.batch();
    urls.slice(i, i + 400).forEach((url, k) => {
      const ref = docs.doc(); ids.push(ref.id);
      batch.set(ref, { name: `Quick Capture ${i + k + 1} of ${urls.length}.jpg`, type: 'image/jpeg', size: 0, storageUrl: url, dataUrl: null, pendingUpload: false,
        jobId, jobName: job.name || job.address || '', category: 'Photo', notes: 'From Quick Capture' + (cap.senderName ? ' by ' + cap.senderName : ''),
        captureId: capId, storagePath: (cap.photoPaths || [])[i + k] || '', companyId: cid,
        uploadedAt: admin.firestore.FieldValue.serverTimestamp(), uploadedDate: today,
        uploadedBy: cap.senderEmail || '', uploadedByName: cap.senderName || cap.senderEmail || 'Quick Capture' });
    });
    await batch.commit();
  }
  if (vids.length) {
    const batch = db.batch();
    vids.slice(0, 400).forEach((v, k) => {
      const ref = docs.doc(); ids.push(ref.id);
      batch.set(ref, { name: String(v.name || `Quick Capture video ${k + 1}`).slice(0, 200), type: String(v.type || 'video/mp4'), size: Number(v.size) || 0, storageUrl: v.url, dataUrl: null, pendingUpload: false,
        jobId, jobName: job.name || job.address || '', category: 'Photo', notes: 'Video from Quick Capture' + (cap.senderName ? ' by ' + cap.senderName : ''),
        captureId: capId, storagePath: v.path || '', companyId: cid,
        uploadedAt: admin.firestore.FieldValue.serverTimestamp(), uploadedDate: today,
        uploadedBy: cap.senderEmail || '', uploadedByName: cap.senderName || cap.senderEmail || 'Quick Capture' });
    });
    await batch.commit();
  }
  // QC_FILES_V1: attached documents go to the job's Documents with a sensible category.
  const docFiles = (cap.files || []).filter(f => f && f.url);
  if (docFiles.length) {
    const cat = n => /inspect/i.test(n) ? 'Inspection' : /permit/i.test(n) ? 'Permit' : /invoice|bill/i.test(n) ? 'Invoice' : /contract|agreement/i.test(n) ? 'Contract' : /plan|drawing|blueprint/i.test(n) ? 'Plans & Drawings' : /insur|coi/i.test(n) ? 'Insurance' : /change order/i.test(n) ? 'Change Order' : 'Other';
    const batch = db.batch();
    docFiles.slice(0, 400).forEach(f => {
      const ref = docs.doc(); ids.push(ref.id);
      batch.set(ref, { name: String(f.name || 'Quick Capture file').slice(0, 200), type: String(f.type || 'application/octet-stream'), size: Number(f.size) || 0, storageUrl: f.url, dataUrl: null, pendingUpload: false,
        jobId, jobName: job.name || job.address || '', category: cat(String(f.name || '')), notes: 'File from Quick Capture' + (cap.senderName ? ' by ' + cap.senderName : ''),
        captureId: capId, storagePath: f.path || '', companyId: cid,
        uploadedAt: admin.firestore.FieldValue.serverTimestamp(), uploadedDate: today,
        uploadedBy: cap.senderEmail || '', uploadedByName: cap.senderName || cap.senderEmail || 'Quick Capture' });
    });
    await batch.commit();
  }
  return ids;
}
async function qcFile(db, cid, cap, capRef, jobId, ai) {
  const jobRef = db.collection('companies').doc(cid).collection('jobs').doc(jobId);
  const jobSnap = await jobRef.get();
  if (!jobSnap.exists) throw new Error('Job not found');
  const job = jobSnap.data();
  const now = Date.now();
  const who = cap.senderName || cap.senderEmail || 'Teammate';
  const noteText = `📥 Quick Capture from ${who}\n\n${ai.note || ai.summary || ''}` +
    (cap.transcript ? `\n\nWhat ${who.split(' ')[0]} said:\n"${cap.transcript}"` : '') +
    (ai.questions && ai.questions.length ? `\n\nStill needed from ${who.split(' ')[0]}:\n- ${ai.questions.join('\n- ')}` : '');
  const noteRef = await jobRef.collection('jobNotes').add({
    text: noteText.slice(0, 6000), category: ai.category || 'General', mentions: [],
    authorEmail: cap.senderEmail || '', authorName: who + ' (Quick Capture)',
    captureId: capRef.id, photoUrls: (cap.photoUrls || []).slice(0, 24), photoCount: (cap.photoUrls || []).length,
    files: (cap.files || []).filter(f => f && f.url).map(f => ({ name: f.name || 'File', url: f.url })).slice(0, 50),
    createdAt: admin.firestore.FieldValue.serverTimestamp(), createdMs: now,
  });
  // QC_PHOTOS_V2: every photo also lands in the job's Photos section (company documents, category Photo).
  const photoDocIds = await qcAddPhotosToJob(db, cid, cap, capRef.id, jobId, job);
  const todos = db.collection('companies').doc(cid).collection('todos');
  const base = { jobId, jobName: job.name || job.address || '', done: false, source: 'quick_capture', captureId: capRef.id,
    createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: cap.senderEmail || '', createdByName: who };
  const todoIds = [];
  for (const t of (ai.todos || []).slice(0, 5)) {
    const r = await todos.add({ ...base, text: '📥 ' + String(t.text || '').slice(0, 300), priority: t.priority === 'high' ? 'high' : 'normal',
      dueDate: /^\d{4}-\d{2}-\d{2}$/.test(t.dueDate || '') ? t.dueDate : '', assignee: cap.assigneeEmail || '', assigneeName: cap.assigneeName || '' });
    todoIds.push(r.id);
  }
  if (ai.questions && ai.questions.length && cap.senderEmail) {
    const r = await todos.add({ ...base, text: `❓ Add details in JobsMetrix (Quick Capture on ${job.jobNumber || job.name || 'job'}): ${ai.questions.join(' · ')}`.slice(0, 500),
      priority: 'high', dueDate: '', assignee: cap.senderEmail, assigneeName: who });
    todoIds.push(r.id);
  }
  await jobRef.update({ lastActivity: admin.firestore.FieldValue.serverTimestamp(), lastActivityNote: 'Quick Capture: ' + String(ai.summary || '').slice(0, 120) }).catch(() => {});
  await capRef.update({ status: 'filed', jobId, jobLabel: qcLabel(job), noteId: noteRef.id, todoIds, photoDocIds,
    filedAt: admin.firestore.FieldValue.serverTimestamp() });
}
async function qcProcess(cid, capId, cap) {
  const db = admin.firestore();
  const capRef = db.collection('companies').doc(cid).collection('jobs').doc('_inbox').collection('captures').doc(capId);
  await capRef.update({ status: 'reading' });
  // Active jobs + open leads to match against.
  const jobsSnap = await db.collection('companies').doc(cid).collection('jobs').get();
  const jobs = jobsSnap.docs.filter(d => !d.id.startsWith('_') && !d.data().archived).map(d => { const j = d.data();
    return { id: d.id, n: j.jobNumber || '', name: j.name || '', client: j.client || '', addr: j.address || '', phone: j.phone || j.clientPhone || '', email: j.email || j.clientEmail || '', status: j.status || '' }; }).slice(0, 250);
  const leadsSnap = await db.collection('companies').doc(cid).collection('leads').get().catch(() => null);
  const leads = leadsSnap ? leadsSnap.docs.filter(d => !d.data().dupOf && !d.data().jobArchived && !/won|lost|dead|converted/i.test(String(d.data().stage || d.data().status || ''))).map(d => { const l = d.data();
    return { id: d.id, name: l.name || l.contactName || '', addr: l.address || '', phone: l.phone || '', email: l.email || '' }; }).slice(0, 150) : [];
  const content = [];
  for (const p of (cap.photoPaths || []).slice(0, 20)) { // QC_PHOTOS_V2: AI reads the first 20; every photo is still filed
    try { const [buf] = await admin.storage().bucket().file(p).download();
      content.push({ type: 'image', source: { type: 'base64', media_type: /\.png$/i.test(p) ? 'image/png' : 'image/jpeg', data: buf.toString('base64') } }); } catch (e) { console.warn('qc photo', p, e.message); }
  }
  // QC_FILES_V1: the AI reads up to 3 attached PDFs (an inspection report, a permit…).
  const qcDocs = (cap.files || []).filter(f => f && f.path);
  let pdfRead = 0;
  for (const f of qcDocs) {
    if (pdfRead >= 3 || !/pdf/i.test(String(f.type || '') + ' ' + String(f.name || '')) || Number(f.size) > 20 * 1024 * 1024) continue;
    try { const [buf] = await admin.storage().bucket().file(f.path).download();
      content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') }, title: String(f.name || 'Attached file').slice(0, 200) }); pdfRead++; } catch (e) { console.warn('qc file', f.path, e.message); }
  }
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const vidCount = (cap.videos || []).length;
  content.push({ type: 'text', text: `${qcDocs.length ? `(They attached ${qcDocs.length} file(s): ${qcDocs.map(f => f.name).join(', ')}.${pdfRead ? ' The PDFs are above; use what they say.' : ''} The files are filed to the job's Documents.)\n` : ''}${vidCount ? `(They also sent ${vidCount} video(s) you can't see; they're filed with the photos.)\n` : ''}You file messages for JTXD Contracting, a home remodeling company. A team member (${cap.senderName || cap.senderEmail}, ${cap.senderRole || 'team member'}) sent ${content.length ? `the photo(s)/screenshot(s) above${(cap.photoPaths || []).length > content.length ? ` (the first ${content.length} of ${(cap.photoPaths || []).length})` : ''}` : 'no screenshots'} plus this note they spoke out loud:
"${String(cap.transcript || '').slice(0, 3000) || '(no spoken note)'}"
${cap.jobHint ? 'They said it is about job id: ' + cap.jobHint : ''}
Today is ${today}.

ACTIVE JOBS (id | job # | name | client | address | phone | email | status):
${jobs.map(j => [j.id, j.n, j.name, j.client, j.addr, j.phone, j.email, j.status].join(' | ')).join('\n') || '(none)'}

OPEN LEADS (id | name | address | phone | email):
${leads.map(l => [l.id, l.name, l.addr, l.phone, l.email].join(' | ')).join('\n') || '(none)'}

A batch of property photos or videos from an investor usually means a HIPSHOT request: a quick price range for a property they're thinking of buying, before any walkthrough. If so, say "Hipshot request" in the summary, add a to-do to give the investor a hipshot range, and if the property isn't already a job or lead, use matchType "none" and fill contact with the investor's name and the property address.

Work out what this is about and what needs to happen. Match it to ONE job or lead using names, addresses, phone numbers and details in the screenshot and the spoken note. Only use confidence 0.75+ when the match is clear.

Return ONLY JSON, no other text:
{"summary":"one sentence: who, what, which job","matchType":"job | lead | none","matchId":"id from the lists, or empty","confidence":0.0,"reason":"why this match","category":"General | Issue / Concern | Customer Request | Schedule | Materials | Change Order","note":"clear note for the job file: who said what, what was asked or decided, dates, amounts, addresses. Plain sentences. Do not invent anything not in the screenshot or spoken note.","todos":[{"text":"specific action, starting with a verb","priority":"normal | high","dueDate":"YYYY-MM-DD or empty"}],"questions":["facts only the sender would know that the office needs to act, e.g. budget, scope, who to call; empty if nothing is missing"],"contact":{"name":"customer name if shown, else empty","phone":"","email":"","address":"job address if shown, else empty"},"hipshot":false,"hipshotLow":0,"hipshotHigh":0}
Set "hipshot" true when this is an investor property needing (or getting) a hipshot price range. If the sender says the range ("75 to 90"), put it in hipshotLow/hipshotHigh in whole dollars (75000, 90000); otherwise 0.
Keep todos to what is actually needed (0-3). If the screenshot is unreadable, say so in summary and leave todos empty.` });
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 2000, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
  const txt = (j.content || []).map(b => b.text || '').join('');
  let ai = null; try { ai = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)); } catch (e) {}
  if (!ai) throw new Error('Could not read the AI reply');
  ai = { summary: String(ai.summary || '').slice(0, 300), matchType: ['job', 'lead'].includes(ai.matchType) ? ai.matchType : 'none', matchId: String(ai.matchId || ''),
    confidence: Math.max(0, Math.min(1, Number(ai.confidence) || 0)), reason: String(ai.reason || '').slice(0, 300), category: String(ai.category || 'General').slice(0, 40),
    note: String(ai.note || '').slice(0, 4000), todos: Array.isArray(ai.todos) ? ai.todos.slice(0, 3) : [],
    questions: Array.isArray(ai.questions) ? ai.questions.map(q => String(q).slice(0, 200)).filter(Boolean).slice(0, 4) : [],
    contact: ['name', 'phone', 'email', 'address'].reduce((o, k) => { o[k] = String((ai.contact && ai.contact[k]) || '').slice(0, 200); return o; }, {}),
    hipshot: ai.hipshot === true, hipshotLow: Math.max(0, Math.round(Number(ai.hipshotLow) || 0)), hipshotHigh: Math.max(0, Math.round(Number(ai.hipshotHigh) || 0)) };
  if (ai.matchType === 'job' && !jobs.some(x => x.id === ai.matchId)) { ai.matchType = 'none'; ai.matchId = ''; }
  if (ai.matchType === 'lead' && !leads.some(x => x.id === ai.matchId)) { ai.matchType = 'none'; ai.matchId = ''; }
  const hintOk = cap.jobHint && jobs.some(x => x.id === cap.jobHint);
  await capRef.update({ ai, status: 'read' });
  if (hintOk) return qcFile(db, cid, cap, capRef, cap.jobHint, ai);
  const matched = ai.matchType === 'job' ? jobsSnap.docs.find(d => d.id === ai.matchId) : null;
  if (matched && ai.confidence >= QC_CONFIDENT && QC_CLOSED.includes(matched.data().status)) {
    // Same customer, but that job is closed: this is new work. Park it with the details for a new job.
    const m = matched.data();
    const from = { jobId: matched.id, label: qcLabel(m), client: m.client || '', address: m.address || '', phone: m.phone || m.clientPhone || '', email: m.email || m.clientEmail || '' };
    const t = await db.collection('companies').doc(cid).collection('todos').add({
      text: `📥 New job needed for ${from.client || from.address || 'a past customer'}: ${ai.summary || ''} (their old job ${m.jobNumber || ''} is closed)`.slice(0, 500),
      priority: 'normal', dueDate: '', jobId: '', jobName: '', done: false, source: 'quick_capture', captureId: capId,
      assignee: cap.assigneeEmail || '', assigneeName: cap.assigneeName || '',
      createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: cap.senderEmail || '', createdByName: cap.senderName || '',
    });
    return capRef.update({ status: 'new_job', newJobFrom: from, reviewTodoId: t.id });
  }
  if (ai.matchType === 'job' && ai.confidence >= QC_CONFIDENT) return qcFile(db, cid, cap, capRef, ai.matchId, ai);
  // Lead or unsure: park it for a person, with a to-do so it isn't missed.
  const lead = ai.matchType === 'lead' ? leads.find(x => x.id === ai.matchId) : null;
  if (lead && ai.confidence >= QC_CONFIDENT) {
    const ld = leadsSnap.docs.find(d => d.id === lead.id).data();
    if (ld.jobId && jobs.some(x => x.id === ld.jobId)) return qcFile(db, cid, cap, capRef, ld.jobId, ai);
    return qcFileToLead(db, cid, cap, capRef, lead.id, ai, false); // QC_LEADS_V1: photos + note go on the lead
  }
  // QC_LEADS_V1: a new investor property for a hipshot becomes a lead at Hipshot stage, photos attached.
  if (!lead && ai.hipshot && (ai.contact.name || ai.contact.address)) return qcFileToLead(db, cid, cap, capRef, null, ai, true);
  const t = await db.collection('companies').doc(cid).collection('todos').add({
    text: (lead ? `📥 Lead ${lead.name}: ` : '📥 Quick Capture needs a job: ') + (ai.summary || 'open the Quick Capture inbox'),
    priority: 'normal', dueDate: '', jobId: '', jobName: '', done: false, source: 'quick_capture', captureId: capId,
    assignee: cap.assigneeEmail || '', assigneeName: cap.assigneeName || '',
    createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: cap.senderEmail || '', createdByName: cap.senderName || '',
  });
  await capRef.update({ status: lead ? 'lead' : 'needs_job', leadId: lead ? lead.id : '', leadName: lead ? lead.name : '', reviewTodoId: t.id });
}
// PHOTO_EST_V1 (Travis 12/28/26): photos + spoken walkthrough -> answers to the
// app's own room questions. The app prices them from the catalog (never the AI).
exports.photoEstimateRun = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 540, memory: '2GB' })
  .firestore.document('companies/{cid}/jobs/{jobId}/photoEstimates/{runId}').onCreate(async (snap) => {
    if ((snap.data() || {}).status !== 'queued') return; // the phone creates it as 'uploading'; photoEstimateQueued starts it
    try { await require('./photo-estimate').peRun(admin, snap, process.env.ANTHROPIC_API_KEY); }
    catch (e) { console.error('photoEstimateRun', e.message); await snap.ref.update({ status: 'error', error: String(e.message).slice(0, 400) }).catch(() => {}); }
  });
// Runs once, when the phone finishes uploading and flips the run from 'uploading' to 'queued'.
exports.photoEstimateQueued = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 540, memory: '2GB' })
  .firestore.document('companies/{cid}/jobs/{jobId}/photoEstimates/{runId}').onUpdate(async (chg) => {
    const snap = chg.after;
    if ((snap.data() || {}).status !== 'queued' || (chg.before.data() || {}).status === 'queued') return;
    try { await require('./photo-estimate').peRun(admin, snap, process.env.ANTHROPIC_API_KEY); }
    catch (e) { console.error('photoEstimateQueued', e.message); await snap.ref.update({ status: 'error', error: String(e.message).slice(0, 400) }).catch(() => {}); }
  });
exports.quickCaptureOnCreate = functions.runWith({ secrets: ['ANTHROPIC_API_KEY'], timeoutSeconds: 300, memory: '1GB' })
  .firestore.document('companies/{cid}/jobs/_inbox/captures/{capId}').onCreate(async (snap, ctx) => {
    try { await qcProcess(ctx.params.cid, ctx.params.capId, snap.data()); }
    catch (e) { console.error('quickCapture', e.message); await snap.ref.update({ status: 'error', error: String(e.message).slice(0, 300) }).catch(() => {}); }
  });
// QC_LEADS_V1: a person turns a parked capture into a new lead (photos attached), or files it to an existing lead.
exports.quickCaptureToLead = functions.runWith({ timeoutSeconds: 60 }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const cid = context.auth.token.companyId;
  if (!cid) throw new functions.https.HttpsError('permission-denied', 'No company on this account.');
  const capId = String((data && data.captureId) || ''), leadId = String((data && data.leadId) || '');
  if (!capId) throw new functions.https.HttpsError('invalid-argument', 'No capture.');
  const db = admin.firestore();
  const capRef = db.collection('companies').doc(cid).collection('jobs').doc('_inbox').collection('captures').doc(capId);
  const s = await capRef.get();
  if (!s.exists) throw new functions.https.HttpsError('not-found', 'Capture not found.');
  const cap = s.data();
  const ai = Object.assign({ summary: '', note: '', todos: [], hipshot: false, hipshotLow: 0, hipshotHigh: 0 }, cap.ai || {});
  const c = (data && data.contact) || {};
  ai.contact = ['name', 'phone', 'email', 'address'].reduce((o, k) => { o[k] = String(c[k] || (cap.ai && cap.ai.contact && cap.ai.contact[k]) || '').slice(0, 200); return o; }, {});
  if (data && data.hipshot) ai.hipshot = true;
  if (leadId) {
    const l = await db.collection('companies').doc(cid).collection('leads').doc(leadId).get();
    if (!l.exists) throw new functions.https.HttpsError('not-found', 'Lead not found.');
    await qcFileToLead(db, cid, cap, capRef, leadId, ai, false);
  } else {
    if (!ai.contact.name && !ai.contact.address) throw new functions.https.HttpsError('invalid-argument', 'Add a name or an address.');
    await qcFileToLead(db, cid, cap, capRef, null, ai, true);
  }
  if (cap.reviewTodoId) await db.collection('companies').doc(cid).collection('todos').doc(cap.reviewTodoId).update({ done: true, doneAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
  return { ok: true };
});
// A person picks the job for a parked capture (or moves a filed one).
exports.quickCaptureFile = functions.runWith({ timeoutSeconds: 60 }).https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  const cid = context.auth.token.companyId;
  if (!cid) throw new functions.https.HttpsError('permission-denied', 'No company on this account.');
  const capId = String((data && data.captureId) || ''), jobId = String((data && data.jobId) || '');
  if (!capId || !jobId || jobId.startsWith('_')) throw new functions.https.HttpsError('invalid-argument', 'Pick a job.');
  const db = admin.firestore();
  const capRef = db.collection('companies').doc(cid).collection('jobs').doc('_inbox').collection('captures').doc(capId);
  const s = await capRef.get();
  if (!s.exists) throw new functions.https.HttpsError('not-found', 'Capture not found.');
  const cap = s.data();
  if (cap.status === 'filed' && cap.filedTo !== 'lead') {
    // Move a filed capture: its note and to-dos go to the new job.
    if (cap.jobId === jobId) return { ok: true };
    const jobs = db.collection('companies').doc(cid).collection('jobs');
    const toSnap = await jobs.doc(jobId).get();
    if (!toSnap.exists) throw new functions.https.HttpsError('not-found', 'Job not found.');
    const to = toSnap.data();
    if (cap.noteId) {
      const oldNote = jobs.doc(cap.jobId).collection('jobNotes').doc(cap.noteId);
      const n = await oldNote.get();
      if (n.exists) { const nr = await jobs.doc(jobId).collection('jobNotes').add(n.data()); await oldNote.delete(); await capRef.update({ noteId: nr.id }); }
    }
    for (const id of (cap.todoIds || [])) await db.collection('companies').doc(cid).collection('todos').doc(id).update({ jobId, jobName: to.name || to.address || '' }).catch(() => {});
    const pids = cap.photoDocIds || [];
    for (let i = 0; i < pids.length; i += 400) {
      const b = db.batch();
      pids.slice(i, i + 400).forEach(id => b.update(db.collection('companies').doc(cid).collection('documents').doc(id), { jobId, jobName: to.name || to.address || '' }));
      await b.commit().catch(e => console.warn('qc move photos', e.message));
    }
    await capRef.update({ jobId, jobLabel: qcLabel(to), movedAt: admin.firestore.FieldValue.serverTimestamp(), movedBy: context.auth.token.email || '' });
    return { ok: true, moved: true };
  }
  await qcFile(db, cid, cap, capRef, jobId, cap.ai || { summary: '', note: cap.transcript || '', todos: [], questions: [] });
  if (cap.reviewTodoId) await db.collection('companies').doc(cid).collection('todos').doc(cap.reviewTodoId).update({ done: true, completedAt: admin.firestore.FieldValue.serverTimestamp(), completedBy: context.auth.token.email || '' }).catch(() => {});
  return { ok: true };
});

// MAINT_V1 (12/15/26): Maintenance section (service call authorizations + master service agreements)
Object.assign(exports, require('./maint'));
Object.assign(exports, require('./co-sync')); // CO_SYNC_V1
Object.assign(exports, require('./co-collect-close')); // CO_COLLECT_CLOSE_V1
Object.assign(exports, require('./jaxed-todo')); // JAXED_TODO_V1

// HIPSHOT_PRICES_V2 (Travis 12/24/26): public, read-only price ranges for the free Hipshot page
// (kytalyst.com/hipshot.html). Reads JTXD's own estimates with the Admin SDK and returns ONLY a
// marked-up low and high for kitchens, baths and flooring. No cost, markup, job count, name or
// address. The company is fixed here on purpose: this must never accept a company id, or it would
// expose another company's pricing. The extra markup is private, in
// settings/hipshotPricing { cushionPct }; until it is set, no prices are published. Recomputed once a day.
const HIPSHOT_COMPANY_ID = 'mtOiSAzppjVbxKdHRJBH';   // JTXD Contracting
const HIPSHOT_TTL_MS = 24 * 3600e3;
const HIPSHOT_ORIGINS = ['https://kytalyst.com', 'https://www.kytalyst.com'];
// Travis's private Hipshot test site (a Firebase preview address in this project).
const HIPSHOT_TEST_ORIGIN = /^https:\/\/kytrac-72d91--hipshot-test-[a-z0-9]+\.web\.app$/;
let hipshotMem = null;
async function hipshotCompute(db) {
  const { summarize } = require('./hipshot-prices');
  const co = db.collection('companies').doc(HIPSHOT_COMPANY_ID);
  const jobSnap = await co.collection('jobs').get();
  // JOB_RATES_V1: Residential Remodel jobs are priced at $125 an hour. They stay out of investor price ranges.
  const jobDocs = jobSnap.docs.filter(d => !d.data().archived && !(Number(d.data().laborRate) > 100));
  const readJob = async jobDoc => {
    const groupsSnap = await jobDoc.ref.collection('estimateGroups').get();
    const groups = await Promise.all(groupsSnap.docs.map(async g => {
      const gd = g.data();
      const [direct, subs] = await Promise.all([g.ref.collection('items').get(), g.ref.collection('subgroups').get()]);
      const items = direct.docs.map(d => d.data());
      const subItems = await Promise.all(subs.docs.map(s => s.ref.collection('items').get()));
      subItems.forEach(snap => snap.docs.forEach(d => items.push(d.data())));
      return { name: gd.name || '', stdGroup: !!gd.stdGroup, items };
    }));
    return { groups };
  };
  const jobs = [];
  for (let i = 0; i < jobDocs.length; i += 10) {   // 10 jobs at a time
    jobs.push(...await Promise.all(jobDocs.slice(i, i + 10).map(readJob)));
  }
  return summarize(jobs);
}
exports.hipshotPrices = functions.runWith({ timeoutSeconds: 120, memory: '512MB', maxInstances: 3 }).https.onRequest(async (req, res) => {
  const origin = req.get('Origin') || '';
  if (HIPSHOT_ORIGINS.includes(origin) || HIPSHOT_TEST_ORIGIN.test(origin)) res.set('Access-Control-Allow-Origin', origin);
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'GET') return res.status(405).send('GET only');
  res.set('Cache-Control', 'public, max-age=3600');
  const db = admin.firestore();
  const cacheRef = db.collection('companies').doc(HIPSHOT_COMPANY_ID).collection('settings').doc('hipshotPricesCacheV2');
  try {
    const now = Date.now();
    if (hipshotMem && now - hipshotMem.at < HIPSHOT_TTL_MS) return res.status(200).json(hipshotMem.data);
    const cached = await cacheRef.get();
    if (cached.exists && now - (cached.data().at || 0) < HIPSHOT_TTL_MS) {
      hipshotMem = { at: cached.data().at, data: cached.data().data };
      return res.status(200).json(hipshotMem.data);
    }
    const { publicRanges } = require('./hipshot-prices');
    const summary = await hipshotCompute(db);
    const cfg = await db.collection('companies').doc(HIPSHOT_COMPANY_ID).collection('settings').doc('hipshotPricing').get();
    const data = publicRanges(summary, cfg.exists ? cfg.data().cushionPct : null);
    // Counts only, for the function log; never in the response.
    console.log('hipshotPrices', JSON.stringify({ jobs: summary.jobsWithLines, kitchens: (summary.full.kitchen || {}).n || 0, baths: (summary.full.bath || {}).n || 0, floors: (summary.full.floor || {}).n || 0, published: Object.keys(data.prices) }));
    hipshotMem = { at: now, data };
    if (!Object.keys(data.prices).length) { hipshotMem = null; res.set('Cache-Control', 'no-store'); return res.status(200).json(data); }
    await cacheRef.set({ at: now, data }).catch(e => console.warn('hipshot cache write', e.message));
    return res.status(200).json(data);
  } catch (e) {
    console.error('hipshotPrices failed:', e.message);
    return res.status(500).json({ error: 'Pricing unavailable' });
  }
});

// ── HIPSHOT_INVESTOR_V1: investor calculator (jobsmetrix.com/hipshot/investor.html) ──────────
// The math runs here so investors only ever get the final range (Jason: no line, room or unit prices).
// Every quote is kept in companies/{JTXD}/hipshotQuotes; a bid request becomes a lead that opens in
// the team Hipshot, and the salesperson gets an email right away.
const HIPSHOT_QUOTE = require('./hipshot-quote.js');
const HQ_ORIGINS = ['https://jobsmetrix.com', 'https://www.jobsmetrix.com', 'https://jtxdgroup.com', 'https://www.jtxdgroup.com', 'https://kytalyst.com', 'https://www.kytalyst.com', 'https://kytrac-72d91.web.app'];
function hqCors(req, res) {
  const o = req.get('origin') || '';
  if (HQ_ORIGINS.includes(o) || HIPSHOT_TEST_ORIGIN.test(o)) res.set('Access-Control-Allow-Origin', o);
  res.set('Vary', 'Origin'); res.set('Access-Control-Allow-Methods', 'POST, OPTIONS'); res.set('Access-Control-Allow-Headers', 'Content-Type');
}
function hqIpKey(req) { return require('crypto').createHash('sha256').update(String(req.get('x-forwarded-for') || req.ip || '').split(',')[0] + '|hq').digest('hex').slice(0, 16); }
// HIPSHOT_ACCOUNTS_V1: customers create a free account to see their range; JTXD keeps the list
// (companies/{JTXD}/hipshotCustomers/{uid}) for follow-up and marketing.
async function hqUser(req) {
  const m = String(req.get('authorization') || '').match(/^Bearer (.+)$/);
  if (!m) return null;
  try { return await admin.auth().verifyIdToken(m[1]); } catch (e) { return null; }
}
const hqCustomers = () => admin.firestore().collection('companies').doc(JTXD_COMPANY_ID).collection('hipshotCustomers');
exports.hipshotAccount = functions.runWith({ maxInstances: 5 }).https.onRequest(async (req, res) => {
  hqCors(req, res); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).send('POST only');
  const u = await hqUser(req); if (!u || !u.email) return res.status(401).json({ error: 'Please sign in again.' });
  const b = req.body || {}, s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  try {
    const ref = hqCustomers().doc(u.uid), cur = await ref.get(), now = Date.now();
    const data = { uid: u.uid, email: String(u.email).toLowerCase(), provider: (u.firebase && u.firebase.sign_in_provider) || '', lastSeenMs: now };
    const name = s(b.name, 120) || (cur.exists ? cur.data().name : '') || s(u.name, 120); if (name) data.name = name;
    if (s(b.phone, 40)) data.phone = s(b.phone, 40);
    if (typeof b.marketing === 'boolean' && (b.marketing || !cur.exists || cur.data().marketingOk !== undefined)) data.marketingOk = b.marketing;
    if (!cur.exists) Object.assign(data, { createdMs: now, quoteCount: 0, source: s(b.page, 120) || '/hipshot/', marketingOk: b.marketing !== false });
    await ref.set(data, { merge: true });
    const out = (await ref.get()).data();
    return res.status(200).json({ ok: true, name: out.name || '', phone: out.phone || '', email: out.email });
  } catch (e) { console.error('hipshotAccount failed:', e.message); return res.status(500).json({ error: 'Could not save your account. Please try again.' }); }
});
// Team list of Hipshot customers (JTXD members only).
exports.hipshotCustomerList = functions.runWith({ maxInstances: 3 }).https.onRequest(async (req, res) => {
  hqCors(req, res); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  const u = teamToken(await hqUser(req)); if (!u || !u.email) return res.status(401).json({ error: 'Sign in with Google first.' });
  try {
    const co = (await admin.firestore().collection('companies').doc(JTXD_COMPANY_ID).get()).data() || {};
    const email = String(u.email).toLowerCase();
    if (!((co.memberEmails || []).map(x => String(x).toLowerCase()).includes(email) || String(co.ownerEmail || '').toLowerCase() === email)) return res.status(403).json({ error: 'JTXD team only.' });
    const docs = (await hqCustomers().orderBy('createdMs', 'desc').limit(2000).get()).docs.map(d => d.data());
    return res.status(200).json({ ok: true, customers: docs.map(d => ({ name: d.name || '', email: d.email || '', phone: d.phone || '', createdMs: d.createdMs || 0, lastSeenMs: d.lastSeenMs || 0, quoteCount: d.quoteCount || 0, lastLow: d.lastLow || 0, lastHigh: d.lastHigh || 0, lastAddress: d.lastAddress || '', marketingOk: d.marketingOk !== false, bidRequested: !!d.bidRequested })) });
  } catch (e) { console.error('hipshotCustomerList failed:', e.message); return res.status(500).json({ error: e.message }); }
});
// HIPSHOT_DETAIL_V1 (Travis 12/28/26): line-by-line pricing of a customer's Hipshot for the team,
// re-run from the saved answers, plus the same answers on Jason's current saved rates.
exports.hipshotQuoteDetail = functions.runWith({ maxInstances: 3 }).https.onRequest(async (req, res) => {
  hqCors(req, res); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  const u = teamToken(await hqUser(req)); if (!u || !u.email) return res.status(401).json({ error: 'Sign in with Google first.' });
  try {
    const coRef = admin.firestore().collection('companies').doc(JTXD_COMPANY_ID);
    const co = (await coRef.get()).data() || {};
    const me = String(u.email).toLowerCase();
    if (!((co.memberEmails || []).map(x => String(x).toLowerCase()).includes(me) || String(co.ownerEmail || '').toLowerCase() === me)) return res.status(403).json({ error: 'JTXD team only.' });
    const email = String(req.query.email || '').toLowerCase().slice(0, 160);
    if (!email) return res.status(400).json({ error: 'Which customer?' });
    const rs = await coRef.collection('settings').doc('hipshotPricing').get();
    const jasonRates = (rs.exists && rs.data().jasonRates) || null;
    const J = require('./hipshot-jason.js');
    const docs = (await coRef.collection('hipshotQuotes').where('email', '==', email).get()).docs
      .sort((a, b) => (b.data().createdMs || 0) - (a.data().createdMs || 0)).slice(0, 10);
    const lines = r => (r.sections || []).filter(x => x.low || x.high).map(x => ({ name: x.name, low: x.low, high: x.high,
      lines: (x.lines || []).map(l => ({ label: l.label || '', kind: l.kind || '', group: l.group, scope: l.scope, times: l.times, each: l.each, eachLow: l.eachLow, total: l.total, low: l.low, high: l.high })) }));
    const quotes = docs.map(d => { const x = d.data(); let q = null, w = null;
      try { q = HIPSHOT_QUOTE.quote(x.answers || {}); } catch (e) {}
      try { if (q && jasonRates) w = J.hipshot(q.state, jasonRates); } catch (e) {}
      return { id: d.id, createdMs: x.createdMs || 0, address: x.address || '', savedLow: x.low, savedHigh: x.high,
        low: q ? q.low : null, high: q ? q.high : null, sections: q ? lines(q.result) : [], review: q ? q.review : [], notIncluded: q ? q.notIncluded : [],
        state: q ? q.state : null, jason: w ? { low: w.low, high: w.high, sections: lines(w) } : null }; });
    return res.status(200).json({ ok: true, hasJasonRates: !!jasonRates, quotes });
  } catch (e) { console.error('hipshotQuoteDetail failed:', e.message); return res.status(500).json({ error: e.message }); }
});
exports.hipshotQuote = functions.runWith({ maxInstances: 5 }).https.onRequest(async (req, res) => {
  hqCors(req, res); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).send('POST only');
  const user = await hqUser(req);
  if (!user || !user.email) return res.status(401).json({ error: 'Create your free account or sign in to see your budget.' });
  const db = admin.firestore(), col = db.collection('companies').doc(JTXD_COMPANY_ID).collection('hipshotQuotes');
  try {
    const ip = hqIpKey(req);
    const recent = await col.where('ip', '==', ip).get(); // single-field query (no composite index needed)
    if (recent.docs.filter(d => (d.data().createdMs || 0) >= Date.now() - 600e3).length >= 40) return res.status(429).json({ error: 'Too many tries. Please call us.' });
    const q = HIPSHOT_QUOTE.quote((req.body || {}).answers);
    if (!q.low) return res.status(400).json({ error: 'Answer a few more questions so there is work to price.' });
    const address = String((req.body || {}).address || '').slice(0, 240);
    const ref = await col.add({ ip, uid: user.uid, email: String(user.email).toLowerCase(), createdMs: Date.now(), answers: q.answers, low: q.low, high: q.high, address, page: String((req.body || {}).page || '').slice(0, 200) });
    await hqCustomers().doc(user.uid).set({ uid: user.uid, email: String(user.email).toLowerCase(), lastSeenMs: Date.now(), lastQuoteMs: Date.now(), lastLow: q.low, lastHigh: q.high, lastAddress: address, quoteCount: admin.firestore.FieldValue.increment(1) }, { merge: true }).catch(() => {});
    return res.status(200).json({ ok: true, quoteId: ref.id, low: q.low, high: q.high, scope: q.scope, why: q.why, review: q.review, notIncluded: q.notIncluded });
  } catch (e) {
    console.error('hipshotQuote failed:', e.message);
    return res.status(500).json({ error: 'Could not price it right now. Please call us.' });
  }
});
// HIPSHOT_ROOM_V1: Room by room Hipshot. Prices on the server so costs never reach the browser.
const HIPSHOT_ROOM = require('./hipshot-room.js');
exports.hipshotRoomQuote = functions.runWith({ maxInstances: 5 }).https.onRequest(async (req, res) => {
  hqCors(req, res); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).send('POST only');
  const user = await hqUser(req);
  if (!user || !user.email) return res.status(401).json({ error: 'Create your free account or sign in to see your range.' });
  const col = admin.firestore().collection('companies').doc(JTXD_COMPANY_ID).collection('hipshotQuotes');
  try {
    const ip = hqIpKey(req);
    const recent = await col.where('ip', '==', ip).get();
    if (recent.docs.filter(d => (d.data().createdMs || 0) >= Date.now() - 600e3).length >= 40) return res.status(429).json({ error: 'Too many tries. Please call us.' });
    const q = HIPSHOT_ROOM.quote(req.body || {});
    if (q.error) return res.status(400).json({ error: q.error });
    const ref = await col.add({ kind: 'room', ip, uid: user.uid, email: String(user.email).toLowerCase(), createdMs: Date.now(), answers: q.answers, rooms: q.rooms, low: q.low, high: q.high, page: String((req.body || {}).page || '').slice(0, 200) });
    await hqCustomers().doc(user.uid).set({ uid: user.uid, email: String(user.email).toLowerCase(), lastSeenMs: Date.now(), lastQuoteMs: Date.now(), lastLow: q.low, lastHigh: q.high, quoteCount: admin.firestore.FieldValue.increment(1) }, { merge: true }).catch(() => {});
    return res.status(200).json({ ok: true, quoteId: ref.id, finish: q.finish, rooms: q.rooms, low: q.low, high: q.high });
  } catch (e) {
    console.error('hipshotRoomQuote failed:', e.message);
    return res.status(500).json({ error: 'Could not price it right now. Please call us.' });
  }
});
// Walkthrough request from Room by room: lead with every answer, email to the Hipshot owner.
async function hipshotRoomLead(req, res, co, qs, qd, b, s, name, phone, email) {
  const q = HIPSHOT_ROOM.quote(qd.answers);
  if (q.error) return res.status(400).json({ error: 'Run the estimate first.' });
  const recent = await co.collection('leads').where('createdMs', '>=', Date.now() - 3600e3).get();
  if (recent.docs.filter(d => d.data().source === 'Room by room Hipshot').length >= 20) return res.status(429).json({ error: 'Too many requests. Please call us.' });
  let owner = '';
  try { const r = await co.collection('settings').doc('notifyRouting').get(); owner = r.exists ? (r.data().hipshot || '') : ''; } catch (e) {}
  owner = (owner || 'jason@7pillarsgroup.org').toLowerCase();
  const address = s(b.address, 240), message = s(b.message, 2000);
  const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
  const today = `${ct.getFullYear()}-${String(ct.getMonth() + 1).padStart(2, '0')}-${String(ct.getDate()).padStart(2, '0')}`;
  const money = n => '$' + Number(n).toLocaleString();
  const label = { cab: 'New cabinets', cabN: 'Cabinets now', ctr: 'New countertops', ctrFt: 'Countertop feet', sink: 'Sink', bs: 'Backsplash', cans: 'Can lights', pend: 'Pendants', pendN: 'How many pendants', under: 'Under-cabinet lights', app: 'New appliances', appG: 'Appliance style', floor: 'Flooring', walls: 'Walls',
    tub: 'Tub or shower', sw: 'Shower walls', valve: 'Shower valve', door: 'Shower door', frame: 'Glass door style', toilet: 'Toilet', bowl: 'Bowl shape', van: 'Vanity', sinks: 'Vanity sinks', vw: 'Vanity width', vf: 'Vanity faucet', mir: 'Mirror', light: 'Light', fan: 'Exhaust fan' };
  const roomText = q.rooms.map(r => {
    const z = q.answers.size[r.room], ans = r.room === 'Kitchen' ? q.answers.a.k : q.answers.a.b;
    return [`${r.room}: ${money(r.low)} - ${money(r.high)} (${z.L} x ${z.W} ft, ${z.H} ft ceiling)`, `  Includes ${r.includes}.`]
      .concat(Object.entries(ans).map(([k, v]) => `  ${label[k] || k}: ${v}`)).join('\n');
  }).join('\n\n');
  const summary = `Room by room Hipshot (${q.finish} grade): ${money(q.low)} - ${money(q.high)}`;
  const ref = await co.collection('leads').add({
    companyId: JTXD_COMPANY_ID, name, phone, email, address, type: 'Room remodel', source: 'Room by room Hipshot',
    notes: [summary, roomText, message ? 'Their note: ' + message : ''].filter(Boolean).join('\n\n'),
    stage: 'new', stageChangedAt: Date.now(), owner, nextStep: 'Call to set the walkthrough', nextDue: today, value: 0,
    hipLow: q.low, hipHigh: q.high, roomHipshot: { finish: q.finish, rooms: q.rooms, answers: q.answers, savedMs: Date.now() },
    createdMs: Date.now(), createdBy: 'room-hipshot', formPage: s(b.page, 300),
    activity: [{ type: 'note', note: 'Walkthrough request from Room by room Hipshot: ' + money(q.low) + '-' + money(q.high) + ' (' + q.rooms.map(r => r.room).join(', ') + ')', at: Date.now(), by: 'room-hipshot' }],
  });
  await qs.ref.update({ leadId: ref.id });
  if (qd.uid) await hqCustomers().doc(qd.uid).set(Object.assign({ bidRequested: true, bidLeadId: ref.id }, phone ? { phone } : {}), { merge: true }).catch(() => {});
  try {
    const gmail = await getGmailClient(sendAsFor(JTXD_COMPANY_ID));
    const text = ['New walkthrough request from the Room by room Hipshot.', '', `${name} · ${phone} · ${email}`, `Address: ${address || '(not given)'}`, '', summary, '', roomText, message ? '\nTheir note: ' + message : '', '', 'Find it in JobsMetrix under Leads (source: Room by room Hipshot).'].filter(x => x !== '').join('\n');
    const raw = buildRawMessage({ to: owner, fromEmail: sendAsFor(JTXD_COMPANY_ID), fromName: 'JobsMetrix Hipshot', replyTo: email || undefined,
      subject: `Room by room walkthrough request: ${address || name}`, bodyText: text, bodyHtml: '<pre style="font:14px/1.5 -apple-system,Segoe UI,sans-serif;white-space:pre-wrap">' + text.replace(/[&<>]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m])) + '</pre>' });
    await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
  } catch (e) { console.warn('hipshotRoomLead email failed:', e.message); }
  return res.status(200).json({ ok: true });
}
exports.hipshotBidRequest = functions.runWith({ secrets: ['GMAIL_SERVICE_ACCOUNT_KEY'], maxInstances: 5 }).https.onRequest(async (req, res) => {
  hqCors(req, res); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).send('POST only');
  const b = req.body || {}, s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  if (s(b.website, 200)) return res.status(200).json({ ok: true }); // honeypot
  const name = s(b.name, 120), phone = s(b.phone, 40), email = s(b.email, 160);
  if (!name || (!phone && !email)) return res.status(400).json({ error: 'Name and a phone or email are required.' });
  const db = admin.firestore(), co = db.collection('companies').doc(JTXD_COMPANY_ID);
  try {
    const qs = s(b.quoteId, 60) ? await co.collection('hipshotQuotes').doc(s(b.quoteId, 60)).get() : null;
    if (!qs || !qs.exists) return res.status(400).json({ error: 'Run the estimate first.' });
    const qd = qs.data();
    if (qd.leadId) return res.status(200).json({ ok: true, already: true });
    if (qd.kind === 'room') return await hipshotRoomLead(req, res, co, qs, qd, b, s, name, phone, email);
    const q = HIPSHOT_QUOTE.quote(qd.answers);
    const hourAgo = Date.now() - 3600e3;
    const recent = await co.collection('leads').where('createdMs', '>=', hourAgo).get();
    if (recent.docs.filter(d => d.data().source === 'Investor calculator').length >= 20) return res.status(429).json({ error: 'Too many requests. Please call us.' });
    let owner = '';
    try { const r = await co.collection('settings').doc('notifyRouting').get(); owner = r.exists ? (r.data().hipshot || '') : ''; } catch (e) {} // Jason: bid requests alert him (rotation later)
    owner = (owner || 'jason@7pillarsgroup.org').toLowerCase();
    const address = s(b.address, 240) || qd.address || '';
    const contingency = /^\d{4}-\d{2}-\d{2}$/.test(s(b.contingency, 10)) ? s(b.contingency, 10) : '';
    const uidN = (() => { let i = 0; return () => 'q' + (++i).toString(36) + Math.random().toString(36).slice(2, 6); })();
    const sections = q.state.sections.map(x => ({ uid: x.uid, name: x.name, role: x.role, spread: x.spread == null ? '' : x.spread, roundTo: x.roundTo == null ? '' : x.roundTo, groupText: {},
      lines: x.lines.map(l => ({ uid: uidN(), kind: l.kind, label: l.label || (HIPSHOT_QUOTE && require('./hipshot-jason.js').KINDS[l.kind] || {}).name || 'Line', group: l.group || ((require('./hipshot-jason.js').KINDS[l.kind] || {}).group) || 'Interior', opts: l.opts || {}, amount: l.amount == null ? '' : l.amount, amountHigh: l.amountHigh == null ? '' : l.amountHigh, times: l.times || 1, scope: l.scope || '', notes: '', photos: [] })) }));
    const r = q.result;
    const hipshot = { version: 2, method: 'investor', house: Object.assign({}, r.house, { type: q.answers.type }), notes: 'From the investor calculator. ' + q.review.join(' · '), photos: [], sections,
      result: { low: q.low, high: q.high, summary: r.summary || null, sections: r.sections.map(x => ({ uid: x.uid, name: x.name, role: x.role, low: x.low, high: x.high, groups: x.groups.map(g => ({ name: g.name, text: g.text })), lines: [] })) },
      customerText: 'Estimated renovation budget: $' + q.low.toLocaleString() + ' - $' + q.high.toLocaleString(), savedMs: Date.now(), savedBy: 'investor-calculator', answers: q.answers, why: q.why, review: q.review };
    const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const today = `${ct.getFullYear()}-${String(ct.getMonth() + 1).padStart(2, '0')}-${String(ct.getDate()).padStart(2, '0')}`;
    const notes = [s(b.message, 2000), contingency ? 'Contingency ends ' + contingency : '', s(b.status, 40) ? 'Status: ' + s(b.status, 40) : ''].filter(Boolean).join('\n');
    const ref = await co.collection('leads').add({
      companyId: JTXD_COMPANY_ID, name, phone, email, address, type: q.answers.type === 'multi' ? 'Investor multifamily' : 'Investor flip', source: 'Investor calculator',
      notes, stage: 'new', stageChangedAt: Date.now(), owner, nextStep: 'Call to set the walkthrough', nextDue: contingency && contingency < today ? today : today, value: 0,
      hipLow: q.low, hipHigh: q.high, hipshot, contingencyEnds: contingency, purchaseStatus: s(b.status, 40),
      createdMs: Date.now(), createdBy: 'investor-calculator', formPage: s(b.page, 300),
      activity: [{ type: 'note', note: 'Investor calculator bid request: $' + q.low.toLocaleString() + '-$' + q.high.toLocaleString() + (contingency ? ' · contingency ends ' + contingency : ''), at: Date.now(), by: 'investor-calculator' }],
    });
    await qs.ref.update({ leadId: ref.id });
    if (qd.uid) await hqCustomers().doc(qd.uid).set(Object.assign({ bidRequested: true, bidLeadId: ref.id }, phone ? { phone } : {}), { merge: true }).catch(() => {});
    try {
      const gmail = await getGmailClient(sendAsFor(JTXD_COMPANY_ID));
      const text = [`New bid request from the Hipshot investor calculator.`, ``, `${name} · ${phone} · ${email}`, `Property: ${address || '(not given)'}`,
        `Size: ${(q.answers.sqft + q.answers.extraSqft).toLocaleString()} sq ft total${q.answers.extraSqft ? ` (${q.answers.sqft.toLocaleString()} above ground + ${q.answers.extraSqft.toLocaleString()} extra living area)` : ''}`,
        `Their range: $${q.low.toLocaleString()} - $${q.high.toLocaleString()}`, contingency ? `Contingency ends: ${contingency}` : '', s(b.status, 40) ? `Status: ${s(b.status, 40)}` : '',
        notes ? `Notes: ${s(b.message, 500)}` : '', ``, `Included because they weren't sure: ${q.why.join('; ') || 'nothing'}`, `Needs your eyes: ${q.review.join('; ') || 'nothing flagged'}`, q.notIncluded.length ? `NOT in their range (you price at walkthrough): ${q.notIncluded.join(', ')}` : '',
        ``, `Open it in Hipshot: https://jobsmetrix.com/hipshot/team.html?lead=${ref.id}`].filter(x => x !== '').join('\n');
      const raw = buildRawMessage({ to: owner, fromEmail: sendAsFor(JTXD_COMPANY_ID), fromName: 'JobsMetrix Hipshot', replyTo: email || undefined,
        subject: `Hipshot bid request: ${address || name}${contingency ? ' (contingency ' + contingency + ')' : ''}`, bodyText: text, bodyHtml: '<pre style="font:14px/1.5 -apple-system,Segoe UI,sans-serif;white-space:pre-wrap">' + text.replace(/[&<>]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m])) + '</pre>' });
      await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
    } catch (e) { console.warn('hipshotBidRequest email failed:', e.message); }
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('hipshotBidRequest failed:', e.message);
    return res.status(500).json({ error: 'Could not send it. Please call us.' });
  }
});
