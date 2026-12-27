// TEAM_AUTH_V1 (12/27/26): who counts as a real team sign-in.
// The Hipshot page lets the public create email + password accounts in this same
// Firebase project, and Firebase does not check that they own the email. Company
// access is matched by email, so only a sign-in that PROVES the email may use it:
//   - the email is verified, and
//   - the session is not an email + password one (the team app is Google sign-in only).
// firestore.rules and storage.rules make the same check (teamSignIn()).
'use strict';

function isTeamSignIn(token) {
  const provider = token && token.firebase && token.firebase.sign_in_provider;
  return !!(token && token.email && token.email_verified === true && provider && provider !== 'password');
}

// A token that isn't a team sign-in keeps its uid but loses its email and company access.
function teamToken(token) {
  if (!token || isTeamSignIn(token)) return token;
  const t = { ...token };
  for (const k of ['email', 'companyId', 'role', 'fullAccessOverride']) delete t[k];
  return t;
}
function teamContext(context) {
  if (!context || !context.auth) return context;
  return { ...context, auth: { ...context.auth, token: teamToken(context.auth.token || {}), teamSignIn: isTeamSignIn(context.auth.token) } };
}

// Same firebase-functions object, but every onCall handler gets the safe context,
// so no function (now or later) can forget the check.
function withTeamAuth(functions) {
  const https = (h) => Object.create(h, { onCall: { value: (handler) => h.onCall((data, context) => handler(data, teamContext(context))) } });
  const wrap = (b) => {
    const props = { https: { get: () => https(b.https) } };
    for (const k of ['runWith', 'region']) if (typeof b[k] === 'function') props[k] = { value: (...a) => wrap(b[k](...a)) };
    return Object.create(b, props);
  };
  return wrap(functions);
}

module.exports = { isTeamSignIn, teamToken, withTeamAuth };
