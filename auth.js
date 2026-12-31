import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import { firebaseConfig } from './config.js';
const $=id=>document.getElementById(id);
const fields=[$('email'),$('password')];
let auth, monitor;
function message(t){$('auth-status').textContent=t}
function credentials(){const email=$('email').value.trim(),password=$('password').value;if(!$('auth-form').reportValidity()||password.length<8)throw Error('Enter a valid email and a password of at least 8 characters.');return [email,password]}
function friendly(e){return ({'auth/email-already-in-use':'This email is already registered. Log in instead.','auth/invalid-credential':'Incorrect email or password.','auth/invalid-email':'Enter a valid email.','auth/weak-password':'Choose a stronger password.','auth/operation-not-allowed':'Email/password sign-in is not enabled.','auth/network-request-failed':'Network error. Try again.'})[e.code]||'Authentication failed. Please try again.'}
async function run(fn){try{await fn()}catch(e){message(e.message||friendly(e))}}
try{if(!firebaseConfig.apiKey)throw Error('Firebase authentication is not configured.');auth=getAuth(initializeApp(firebaseConfig));
$('signup').onclick=()=>run(async()=>{const [e,p]=credentials();await createUserWithEmailAndPassword(auth,e,p)});
$('auth-form').onsubmit=e=>{e.preventDefault();run(async()=>{const [email,password]=credentials();await signInWithEmailAndPassword(auth,email,password)})};
$('logout').onclick=()=>run(()=>signOut(auth));
onAuthStateChanged(auth,user=>{const signed=!!user;clearInterval(monitor);if(signed){refreshSnapshot();monitor=setInterval(refreshSnapshot,10000)}else{$('balance').textContent=$('equity').textContent=$('pnl').textContent='—';$('connection').textContent='Sign in to monitor MT5.'}fields.forEach(x=>x.disabled=signed);$('signup').hidden=$('auth-form').querySelector('[type=submit]').hidden=signed;$('logout').hidden=!signed;$('password').value='';message(signed?'Signed in as '+user.email:'Sign in or create an account. MT5 connection is not yet available.')});
}catch(e){message(e.message)}

async function refreshSnapshot(){try{if(!auth?.currentUser)throw Error('Sign in first.');const token=await auth.currentUser.getIdToken();const response=await fetch('/api/snapshot',{headers:{Authorization:'Bearer '+token},cache:'no-store'});if(!response.ok)throw Error('No fresh MT5 snapshot.');const d=await response.json();$('balance').textContent=d.balance+' '+d.currency;$('equity').textContent=d.equity+' '+d.currency;$('pnl').textContent=d.profit+' '+d.currency;$('connection').textContent=(d.demo?'Demo':'Real')+' · '+d.symbol+' · Bid '+d.bid+' · Ask '+d.ask;}catch(e){$('connection').textContent=e.message;}}
$('refresh').onclick=refreshSnapshot;
