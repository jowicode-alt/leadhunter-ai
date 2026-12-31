import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import { firebaseConfig } from './config.js';

const $ = id => document.getElementById(id);
const API_BASE = 'https://leadhunter-ai.jowpanda30.workers.dev';
let auth = null;
let signedInUser = null;

function setAuthMessage(message) { $('auth-status').textContent = message; }
function friendly(error) {
  const messages = {
    'auth/email-already-in-use': 'This email is already registered. Log in instead.',
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/invalid-email': 'Enter a valid email address.',
    'auth/weak-password': 'Choose a stronger password.',
    'auth/operation-not-allowed': 'Email/password sign-in is not enabled in Firebase.',
    'auth/network-request-failed': 'Network error. Check your connection and try again.'
  };
  return messages[error.code] || error.message || 'Authentication failed.';
}
function credentials() {
  const email = $('email').value.trim();
  const password = $('password').value;
  if (!$('auth-form').reportValidity()) throw new Error('Enter your email and password.');
  return { email, password };
}
function clearAccount() {
  $('balance').textContent = $('equity').textContent = $('currency').textContent = '—';
  $('account-meta').textContent = 'No verified broker account yet.';
}
function displayAccount(data) {
  const account = data.account || {};
  $('balance').textContent = account.balance ?? 'Not supplied';
  $('equity').textContent = account.equity ?? 'Not supplied';
  $('currency').textContent = account.currency ?? 'Not supplied';
  $('account-meta').textContent = 'Exness account ' + data.accountId + ' · ' + (account.account_status || account.trade_mode || 'Verified') + '. Read-only connection successful.';
}
try {
  if (!firebaseConfig.apiKey) throw new Error('PrimeBot sign-in is not configured yet. The Firebase web API key must be added to config.js before users can sign in.');
  auth = getAuth(initializeApp(firebaseConfig));
  $('signup').onclick = async () => {
    try { const {email,password}=credentials(); await createUserWithEmailAndPassword(auth,email,password); }
    catch (error) { setAuthMessage(friendly(error)); }
  };
  $('auth-form').onsubmit = async event => {
    event.preventDefault();
    try { const {email,password}=credentials(); await signInWithEmailAndPassword(auth,email,password); }
    catch (error) { setAuthMessage(friendly(error)); }
  };
  $('logout').onclick = async () => { try { await signOut(auth); } catch (error) { setAuthMessage(friendly(error)); } };
  onAuthStateChanged(auth, user => {
    signedInUser = user;
    const signed = !!user;
    $('email').disabled = $('password').disabled = signed;
    $('signup').hidden = $('auth-form').querySelector('[type=submit]').hidden = signed;
    $('logout').hidden = !signed;
    $('connect-exness').disabled = !signed;
    $('password').value = '';
    setAuthMessage(signed ? 'Signed in as ' + user.email : 'Sign in or create your PrimeBot account.');
    $('connection').textContent = signed ? 'Ready to verify your Exness account.' : 'Sign in before connecting a broker.';
    if (!signed) clearAccount();
  });
} catch (error) {
  setAuthMessage(error.message);
}

$('connection-form').onsubmit = async event => {
  event.preventDefault();
  if (!signedInUser) { $('connection').textContent = 'Sign in before connecting Exness.'; return; }
  const button = $('connect-exness');
  button.disabled = true;
  button.textContent = 'Verifying securely…';
  $('connection').textContent = 'Checking your API key and account with Exness. No orders will be placed.';
  try {
    const token = await signedInUser.getIdToken();
    const payload = {
      accountId: $('account-id').value.trim(),
      apiKey: $('api-key').value.trim(),
      privateKey: $('private-key').value,
      discoveryHost: $('discovery-host').value.trim()
    };
    const response = await fetch(API_BASE + '/api/exness/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + token },
      body: JSON.stringify(payload),
      cache: 'no-store'
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Exness connection failed.');
    displayAccount(result);
    $('connection').textContent = result.message;
  } catch (error) {
    clearAccount();
    $('connection').textContent = error.message || 'Could not connect to Exness.';
  } finally {
    // Never retain the private signing key in the page after the request.
    $('private-key').value = '';
    button.disabled = !signedInUser;
    button.textContent = 'Verify Exness connection (read-only)';
  }
};
