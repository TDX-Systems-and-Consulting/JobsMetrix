import * as fb from './vendor/firebase-13.4.0.js';
const OWNER = 'travis@7pillarsgroup.org', $ = id => document.getElementById(id);
const auth = fb.getAuth(fb.initializeApp({ apiKey: 'AIzaSyDoFC2N0rrgwO-vY8SCPb3J-jKgSLYn5BQ', authDomain: 'kytrac-72d91.firebaseapp.com', projectId: 'kytrac-72d91', appId: '1:1061786207687:web:219bce6739311f43b205e2' }, 'testGate'));
fb.onAuthStateChanged(auth, u => {
  const ok = !!u && u.emailVerified && String(u.email).toLowerCase() === OWNER;
  if (ok) { $('testHide')?.remove(); $('testGate').hidden = true; return; }
  if (u) fb.signOut(auth);
  $('testMsg').textContent = u ? 'That account can\'t open this test.' : 'Sign in with your JobsMetrix Google account.';
  $('testIn').hidden = false;
});
$('testIn').onclick = async () => { const p = new fb.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' }); try { await fb.signInWithPopup(auth, p); } catch (e) { $('testMsg').textContent = 'Sign-in did not finish (' + (e.code || e.message) + ').'; } };
