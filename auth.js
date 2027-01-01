import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import { firebaseConfig } from './config.js';
const $=id=>document.getElementById(id);
const API_BASE='https://leadhunter-ai.jowpanda30.workers.dev';
let auth=null,signedInUser=null,verifiedAccountId=null,brokerSession=null,currentPage='login',epoch=0,booting=true;
function finishBoot(){if(!booting)return;booting=false;$('startup-screen').hidden=true;document.querySelector('footer').hidden=false;}
const vault=(()=>{const db=()=>new Promise((resolve,reject)=>{const r=indexedDB.open('primebot-vault',1);r.onupgradeneeded=()=>r.result.createObjectStore('keys');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});const key=async()=>{const d=await db();const get=()=>new Promise((resolve,reject)=>{const t=d.transaction('keys');const r=t.objectStore('keys').get('broker');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});let k=await get();if(!k){k=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);await new Promise((resolve,reject)=>{const t=d.transaction('keys','readwrite');t.objectStore('keys').put(k,'broker');t.oncomplete=resolve;t.onerror=()=>reject(t.error);});}return k;};const bytes=x=>Uint8Array.from(atob(x),c=>c.charCodeAt(0));const encode=x=>btoa(String.fromCharCode(...new Uint8Array(x)));return {async save(uid,payload){const k=await key(),iv=crypto.getRandomValues(new Uint8Array(12));const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},k,new TextEncoder().encode(JSON.stringify(payload)));localStorage.setItem('primebot-broker-'+uid,JSON.stringify({iv:encode(iv),data:encode(data)}));},async load(uid){const raw=localStorage.getItem('primebot-broker-'+uid);if(!raw)return null;const v=JSON.parse(raw),k=await key();const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(v.iv)},k,bytes(v.data));return JSON.parse(new TextDecoder().decode(data));},clear(uid){if(uid)localStorage.removeItem('primebot-broker-'+uid);}};})();let restorePending=false,marketBusy=false;
function setMarketBusy(busy){marketBusy=busy;$('scan-markets').disabled=busy||!verifiedAccountId;$('analyze-market').disabled=busy||!verifiedAccountId;$('timeframe').disabled=busy;}
document.querySelector('footer').hidden=true;
const pages=['login','connect','dashboard','market','signals','paper','activity','risk'];
function showPage(page,write=true){
  if(booting)return;
  if(!pages.includes(page))page='dashboard';
  if(!signedInUser)page='login';
  else if(!verifiedAccountId)page='connect';
  else if(page==='login'||page==='connect')page='dashboard';
  currentPage=page;
  $('login-screen').hidden=page!=='login';
  $('app-screen').hidden=page==='login';
  for(const p of pages.filter(p=>p!=='login'))$(p+'-screen').hidden=p!==page;
  closeMenus();
  if(write&&location.hash!=='#'+page)history.pushState(null,'','#'+page);
  window.scrollTo(0,0);
}
const drawerPairs=[['profile-toggle','profile-menu'],['menu-toggle','nav-menu']];
let activeDrawer=null,drawerTrigger=null;
function closeMenus(restoreFocus=true){if(!activeDrawer)return;activeDrawer.hidden=true;$('drawer-overlay').hidden=true;drawerTrigger.setAttribute('aria-expanded','false');document.body.classList.remove('drawer-open');const trigger=drawerTrigger;activeDrawer=null;drawerTrigger=null;if(restoreFocus)trigger.focus();}
function openDrawer(button,drawer){if(activeDrawer===drawer){closeMenus();return;}closeMenus(false);drawerTrigger=button;activeDrawer=drawer;drawer.hidden=false;$('drawer-overlay').hidden=false;button.setAttribute('aria-expanded','true');document.body.classList.add('drawer-open');drawer.querySelector('[data-close-drawer]').focus();}
for(const [b,m] of drawerPairs)$(b).onclick=()=>openDrawer($(b),$(m));
$('drawer-overlay').onclick=()=>closeMenus();
document.querySelectorAll('[data-close-drawer]').forEach(b=>b.onclick=()=>closeMenus());
document.addEventListener('keydown',e=>{if(!activeDrawer)return;if(e.key==='Escape'){e.preventDefault();closeMenus();return;}if(e.key==='Tab'){const items=[...activeDrawer.querySelectorAll('button:not(:disabled),a[href]')];const first=items[0],last=items[items.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}});
document.querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>showPage(b.dataset.page));
window.addEventListener('hashchange',()=>showPage(location.hash.slice(1),false));
function friendly(e){return ({'auth/email-already-in-use':'This email is already registered. Log in instead.','auth/invalid-credential':'Incorrect email or password.','auth/invalid-email':'Enter a valid email address.','auth/weak-password':'Choose a stronger password.','auth/operation-not-allowed':'Email/password sign-in is not enabled.','auth/network-request-failed':'Network error. Check your connection.'})[e.code]||e.message||'Authentication failed.';}
const monitoredMarkets=['EURUSD','GBPUSD','USDJPY','USDCHF','AUDUSD','USDCAD','NZDUSD','XAUUSD','BTCUSD'];
function clearAnalysis(){$('signal').textContent=$('signal-entry').textContent=$('signal-rsi').textContent='—';$('signal-levels').textContent='Stop-loss and take-profit levels will appear when a confirmed signal is detected.';}
function clearSession(){epoch++;brokerSession=null;verifiedAccountId=null;stopQuotes();stopMonitoring(true);$('bot-pair').value='';loadRisk();epoch++;setMarketBusy(false);$('scan-markets').disabled=true;$('market-results').replaceChildren();$('market-scan-status').textContent='Verify your account to scan all markets.';$('live-status').textContent='OFFLINE';$('background-monitor-status').textContent='Background monitor is stopped.';$('background-monitor-details').textContent='';$('background-monitor-start').disabled=true;$('background-monitor-stop').disabled=true;$('live-engine-start').disabled=true;$('live-engine-stop').disabled=true;$('live-engine-status').textContent='STOPPED · No automated orders are being placed.';$('live-engine-details').textContent='';$('live-engine-start').disabled=true;$('live-engine-stop').disabled=true;$('open-trades').replaceChildren();$('trades-status').textContent='No open trades loaded.';brokerSession=null;verifiedAccountId=null;renderJournal();$('connection-form').reset();$('balance').textContent=$('equity').textContent=$('currency').textContent='—';$('account-meta').textContent='No verified broker account yet.';$('analyze-market').disabled=true;$('analyze-market').textContent='Analyse live candles';$('connect-exness').disabled=false;$('connect-exness').textContent='Verify Exness connection';$('connection').textContent='Enter your broker details.';$('analysis-status').textContent='Sign in and verify your Exness account before analysis.';$('bot-status').textContent='Automated order execution is not enabled.';clearAnalysis();}
function displayAccount(data){const a=data.account||{};$('balance').textContent=a.balance??'—';$('equity').textContent=a.equity??'—';$('currency').textContent=a.currency??'—';$('account-meta').textContent='Exness account '+data.accountId+' · '+(a.account_status||a.trade_mode||'Verified');verifiedAccountId=data.accountId;setMarketBusy(marketBusy);renderJournal();}
async function post(path,payload){const token=await signedInUser.getIdToken();const response=await fetch(API_BASE+path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify(payload),cache:'no-store'});const result=await response.json();if(!response.ok){const rateLimited=response.status===429||/\bHTTP\s+429\b/i.test(result.error||'');const error=new Error(rateLimited?'Exness rate limit reached. Please retry shortly.':result.error||'Request failed.');error.status=rateLimited?429:response.status;throw error;}return result;}
async function backgroundRequest(method,path,payload){const token=await signedInUser.getIdToken();const response=await fetch(API_BASE+path,{method,headers:{authorization:'Bearer '+token,...(payload!==undefined?{'content-type':'application/json'}:{})},...(payload!==undefined?{body:JSON.stringify(payload)}:{}),cache:'no-store'});const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'Background monitor request failed.');return result;}
async function saveBackgroundCredentials(payload,replace=false){if(!replace){const current=await backgroundRequest('GET','/api/background/status');if(current.credentialsStored&&current.accountId===payload.accountId){renderBackgroundStatus(current);return {stored:true,reused:true};}}const result=await backgroundRequest('PUT','/api/background/credentials',payload);$('background-monitor-status').textContent=result.stored?'Exness connection saved.':'Background credential storage was not confirmed.';return result;}
function renderBackgroundStatus(data){
 const running=data.backgroundState==='monitoring',trading=data.backgroundState==='trading';
 $('background-monitor-status').textContent=running?'RUNNING · Account monitoring active.':trading?'Paused during auto trading.':'STOPPED';
 $('background-monitor-start').disabled=running||trading||!data.credentialsStored;$('background-monitor-stop').disabled=!running;
 $('live-engine-start').disabled=trading||!data.credentialsStored;$('live-engine-stop').disabled=!trading;
 $('live-engine-status').textContent=trading?'LIVE EXECUTION RUNNING · '+(data.selectedInstrument||'Selected instrument')+'. Real Exness orders may be submitted when the trend and risk checks pass.':'STOPPED · No automated orders are being placed.';
 $('bot-status').textContent=trading?'LIVE AUTO TRADING RUNNING · '+(data.selectedInstrument||'Selected instrument'):data.credentialsStored?'Auto trading is ready to start after you select a pair.':'Live trading is not armed · Save and verify Exness credentials first.';
 const cycle=data.lastExecutionCycle||data.lastExecutionResult;
 $('live-engine-details').textContent=(cycle?'Last cycle: '+new Date(cycle.at).toLocaleString()+' · '+(cycle.instrument||'')+' · '+(cycle.signal||'')+' · '+(cycle.openPositions??0)+' open account position(s). ':'')+
 (data.pendingOperation?'An Exness operation is awaiting broker confirmation. ':'')+
 (data.entryRetryAt?'New entries paused until '+new Date(data.entryRetryAt).toLocaleTimeString()+'. ':'')+
 (data.lastExecutionError?'Execution warning: '+data.lastExecutionError:'');
 const snap=data.lastSnapshot;if(snap){const when=new Date(snap.monitoredAt).toLocaleString();$('background-monitor-details').textContent='Last account snapshot: '+when+' · '+(snap.openPositions?.length??0)+' open Exness position(s).'+(data.lastMonitorError?' Latest monitor warning: '+data.lastMonitorError:'');}else{$('background-monitor-details').textContent=data.lastMonitorError?'Monitor warning: '+data.lastMonitorError:'No background account snapshot yet.';}
 const streak=Number(data.lossStreak||0);$('loss-lockout-status').textContent=(data.entryLocked?'ENTRY LOCKED · ':'Entries allowed · ')+streak+' consecutive confirmed losing close(s).'+(data.entryLockReason?' '+data.entryLockReason:'');$('reset-loss-lockout').disabled=!data.entryLocked;
}
async function refreshBackgroundStatus(){if(!signedInUser)return;try{const data=await backgroundRequest('GET','/api/background/status');renderBackgroundStatus(data);}catch(error){$('background-monitor-status').textContent='Background service unavailable: '+error.message;$('bot-status').textContent='Execution status unavailable · '+error.message;$('background-monitor-start').disabled=true;$('background-monitor-stop').disabled=true;$('live-engine-start').disabled=true;$('live-engine-stop').disabled=true;}}

try{
 if(!firebaseConfig.apiKey)throw new Error('PrimeBot sign-in is not configured.');
 auth=getAuth(initializeApp(firebaseConfig));
 $('signup').onclick=async()=>{try{if(!$('auth-form').reportValidity())return;const result=await createUserWithEmailAndPassword(auth,$('email').value.trim(),$('password').value);signedInUser=result.user;if(!booting)showPage('connect');}catch(e){$('auth-status').textContent=friendly(e);}};
 $('auth-form').onsubmit=async e=>{e.preventDefault();try{const result=await signInWithEmailAndPassword(auth,$('email').value.trim(),$('password').value);signedInUser=result.user;if(!booting)showPage(verifiedAccountId?'dashboard':'connect');}catch(e){$('auth-status').textContent=friendly(e);}};
 $('logout').onclick=async()=>{const uid=signedInUser?.uid,button=$('logout');if(button.disabled)return;button.disabled=true;try{try{await backgroundRequest('POST','/api/background/stop',{});}catch(stopError){console.warn('Live stop request did not confirm; credential deletion will still be attempted.',stopError);}await backgroundRequest('DELETE','/api/background/credentials/delete');await signOut(auth);signedInUser=null;epoch++;finishBoot();showPage('login');try{vault.clear(uid);clearSession();}catch(e){console.warn('Session cleanup failed',e);brokerSession=null;verifiedAccountId=null;} }catch(e){$('profile-email').textContent='Logout paused because the cloud trading credentials could not be cleared: '+friendly(e);}finally{button.disabled=false;}};
 onAuthStateChanged(auth,user=>{const changed=signedInUser?.uid!==user?.uid;signedInUser=user;finishBoot();if(changed){try{clearSession();}catch(e){console.warn('Session reset failed',e);brokerSession=null;verifiedAccountId=null;}}$('password').value='';$('profile-email').textContent=user?.email||'';$('auth-status').textContent=user?'':'Sign in or create your PrimeBot account.';if(!user){finishBoot();showPage('login',false);return;}if(verifiedAccountId){finishBoot();showPage(location.hash.slice(1)||'dashboard',false);return;}if(!changed&&!booting){showPage('connect',false);return;}if(user){const uid=user.uid,run=epoch;restorePending=true;Promise.race([vault.load(uid),new Promise((_,reject)=>setTimeout(()=>reject(new Error('Session restoration timed out. Please verify your Exness account again.')),12000))]).then(async payload=>{if(run!==epoch)return;if(!payload){finishBoot();showPage('connect',false);return;}finishBoot();showPage('connect',false);const result=await post('/api/exness/connect',payload);if(run!==epoch)return;brokerSession=payload;displayAccount(result);try{await saveBackgroundCredentials(payload);await refreshBackgroundStatus();}catch(bgError){$('background-monitor-status').textContent='Background monitor credential setup failed: '+bgError.message;}$('background-monitor-start').disabled=false;refreshTrades();$('analysis-status').textContent='Account restored. Ready for analysis.';finishBoot();showPage(location.hash.slice(1)||'dashboard',false);}).catch(e=>{if(run===epoch){finishBoot();showPage('connect',false);$('connection').textContent='Saved connection could not be restored: '+e.message;}}).finally(()=>{restorePending=false;});}});
}catch(e){finishBoot();$('auth-status').textContent=e.message;showPage('login',false);}
$('connection-form').onsubmit=async e=>{
 e.preventDefault();if(!signedInUser)return;const uid=signedInUser.uid,button=$('connect-exness'),run=epoch;button.disabled=true;button.textContent='Verifying securely…';$('connection').textContent='Checking your Exness account. No orders will be placed.';
 try{const payload={accountId:$('account-id').value.trim(),apiKey:$('api-key').value.trim(),privateKey:$('private-key').value,discoveryHost:$('discovery-host').value.trim()};const result=await post('/api/exness/connect',payload);if(run!==epoch)return;await vault.save(uid,payload);if(run!==epoch){vault.clear(uid);return;}brokerSession=payload;displayAccount(result);$('connection').textContent=result.message;try{await saveBackgroundCredentials(payload,true);await refreshBackgroundStatus();}catch(bgError){$('background-monitor-status').textContent='Background monitor credential setup failed: '+bgError.message;}$('background-monitor-start').disabled=false;refreshTrades();$('analysis-status').textContent='Account verified. Ready for analysis.';$('connection-form').reset();showPage('dashboard');}
 catch(e){if(run===epoch){brokerSession=null;verifiedAccountId=null;$('connection').textContent=e.message||'Could not connect to Exness.';}}
 finally{if(run===epoch){button.disabled=false;button.textContent='Verify Exness connection';}}
};
$('live-engine-start').onclick=async()=>{
 const button=$('live-engine-start'),instrument=$('bot-pair').value;
 if(!brokerSession||!signedInUser||!verifiedAccountId){$('live-engine-status').textContent='Verify your Exness account first.';return;}
 if(!monitoredMarkets.includes(instrument)){$('live-engine-status').textContent='Select a trading pair before starting auto trading.';return;}
 button.disabled=true;$('live-engine-status').textContent='Verifying Exness trading permission, instrument limits and account safeguards…';
 try{
  const result=await backgroundRequest('POST','/api/background/start',{instrument,confirmLiveTrading:true});
  $('live-engine-status').textContent=result.message||'PrimeBot live execution started.';
  await refreshBackgroundStatus();
 }catch(error){$('live-engine-status').textContent='Auto trading did not start: '+error.message;button.disabled=false;}
};
$('live-engine-stop').onclick=async()=>{
 const button=$('live-engine-stop');button.disabled=true;$('live-engine-status').textContent='Stopping new automated entries…';
 try{await backgroundRequest('POST','/api/background/stop',{});await refreshBackgroundStatus();}
 catch(error){$('live-engine-status').textContent='Could not stop auto trading: '+error.message;button.disabled=false;}
};
$('background-monitor-start').onclick=async()=>{const button=$('background-monitor-start');if(!brokerSession||!signedInUser){$('background-monitor-status').textContent='Verify your Exness account first.';return;}button.disabled=true;$('background-monitor-status').textContent='Connecting to Exness…';try{const result=await backgroundRequest('POST','/api/background/monitor/start',{});renderBackgroundStatus({backgroundState:result.backgroundState,credentialsStored:true,lastSnapshot:result.snapshot,lastMonitorError:null});$('background-monitor-status').textContent='RUNNING · Account monitoring active.';}catch(error){$('background-monitor-status').textContent='Could not start background monitoring: '+error.message;button.disabled=false;}};
$('background-monitor-stop').onclick=async()=>{const button=$('background-monitor-stop');button.disabled=true;try{await backgroundRequest('POST','/api/background/monitor/stop',{});await refreshBackgroundStatus();}catch(error){$('background-monitor-status').textContent='Could not stop background monitoring: '+error.message;button.disabled=false;}};
$('reconcile-loss-streak').onclick=async()=>{const button=$('reconcile-loss-streak');if(!signedInUser){$('loss-lockout-status').textContent='Sign in before reconciling account history.';return;}const fromValue=$('loss-streak-from').value,toValue=$('loss-streak-to').value;if(!fromValue){$('loss-lockout-status').textContent='Choose the earliest date/time covered by your Exness trading history.';return;}const from=new Date(fromValue).toISOString(),to=toValue?new Date(toValue).toISOString():undefined;button.disabled=true;$('loss-lockout-status').textContent='Retrieving every Exness deal-history page and reconciling closed positions…';try{const result=await backgroundRequest('POST','/api/background/loss-streak/reconcile',{from,...(to?{to}:{})});if(!result.reconciled){$('loss-lockout-status').textContent=result.error||'History could not be fully reconciled. No lockout decision was changed.';return;}$('loss-lockout-status').textContent=(result.entryLocked?'ENTRY LOCKED · ':'Entries allowed · ')+result.lossStreak+' consecutive losing closed positions. Checked '+result.positions.length+' completed position(s) across '+result.pages+' history page(s).'+(result.entryLocked?' New entries are blocked; existing positions can still be closed.':'');await refreshBackgroundStatus();}catch(error){$('loss-lockout-status').textContent='History reconciliation failed: '+error.message;}finally{button.disabled=false;}};
$('reset-loss-lockout').onclick=async()=>{if(!signedInUser)return;if(!window.confirm('Reset the persistent three-loss entry lockout? Only do this after reviewing the losses and accepting the risk.'))return;const button=$('reset-loss-lockout');button.disabled=true;try{await backgroundRequest('POST','/api/background/loss-streak/reset',{confirmReset:true});$('loss-lockout-status').textContent='Entry lockout reset by explicit confirmation.';await refreshBackgroundStatus();}catch(error){$('loss-lockout-status').textContent='Could not reset the lockout: '+error.message;button.disabled=false;}};
$('analysis-form').onsubmit=async e=>{
 e.preventDefault();if(marketBusy)return;if(!signedInUser||!verifiedAccountId||!brokerSession){showPage('connect');return;}const button=$('analyze-market'),run=epoch;setMarketBusy(true);button.textContent='Analysing…';$('analysis-status').textContent='Requesting Exness candles. No orders will be placed.';clearAnalysis();
 try{const result=await post('/api/exness/analyze',{...brokerSession,instrument:$('instrument').value.trim(),timeframe:$('timeframe').value});if(run!==epoch)return;const a=result.analysis;recordAnalysis($('instrument').value.trim(),$('timeframe').value,a);$('signal').textContent=a.signal;$('signal-entry').textContent=a.entry;$('signal-rsi').textContent=a.rsi;$('signal-levels').textContent='Stop-loss: '+(a.stopLoss??'—')+' · Take-profit: '+(a.takeProfit??'—')+' · EMA 9: '+a.ema9+' · EMA 21: '+a.ema21+' · ATR: '+a.atr;$('analysis-status').textContent=a.reason+' Candle: '+(a.candleTime??'not supplied')+' · Checked: '+a.analyzedAt+' · '+a.completedCandles+' completed candles. Execution is disabled.';}
 catch(e){if(run===epoch)$('analysis-status').textContent=e.message||'Market analysis failed.';}
 finally{if(run===epoch){setMarketBusy(false);button.textContent='Analyse live candles';}}
};
const riskIds=['risk-percent','risk-reward','risk-max','risk-daily'];
function loadRisk(){try{const v=JSON.parse(localStorage.getItem('primebot-risk-'+(signedInUser?.uid||''))||'{}');for(const id of riskIds)if(v[id])$(id).value=v[id];}catch{}}
$('risk-form').onsubmit=e=>{e.preventDefault();try{localStorage.setItem('primebot-risk-'+(signedInUser?.uid||''),JSON.stringify(Object.fromEntries(riskIds.map(id=>[id,$(id).value]))));$('risk-status').textContent='Settings saved.';}catch{$('risk-status').textContent='Could not save settings.';}};
$('bot-pair').onchange=()=>{if(monitoring)stopMonitoring();};
let monitoring=false,monitorTimer=null,monitorGeneration=0,paperSignal=null,quotePair=null;
const previousSignals=new Map();
function stopMonitoring(reset=false){
 monitoring=false;monitorGeneration++;paperSignal=null;clearTimeout(monitorTimer);monitorTimer=null;stopQuotes();
 $('start-bot').querySelector('strong').textContent='START';
 $('start-bot').querySelector('small').textContent='Market monitoring';
 $('start-bot').setAttribute('aria-label','Start market monitoring');
 $('live-status').textContent='OFFLINE';
 if(!reset){epoch++;$('bot-status').textContent='Monitoring stopped. No orders were placed.';$('market-scan-status').textContent='Monitoring stopped.';}
 else previousSignals.clear();
}
const journalKey=()=>signedInUser&&verifiedAccountId?'primebot-journal-v1-'+signedInUser.uid+'-'+verifiedAccountId:null;
function readJournal(){try{return JSON.parse(localStorage.getItem(journalKey())||'{"history":[],"trades":[]}');}catch{return {history:[],trades:[]};}}
function writeJournal(j){const key=journalKey();if(!key)return;try{localStorage.setItem(key,JSON.stringify(j));}catch{}renderJournal();}
function renderJournal(){
 const j=journalKey()?readJournal():{history:[],trades:[]},closed=j.trades.filter(t=>t.status!=='OPEN'),wins=closed.filter(t=>t.status==='TP').length;
 $('journal-summary').textContent=j.trades.filter(t=>t.status==='OPEN').length+' open paper trades · '+closed.length+' closed · Win rate '+(closed.length?(100*wins/closed.length).toFixed(1)+'%':'—');
 $('signal-history').replaceChildren();for(const h of j.history.slice(0,20)){const p=document.createElement('p');p.textContent=h.instrument+' · '+h.timeframe+' · '+h.signal+' · Entry '+h.entry+' · '+new Date(h.time).toLocaleString();$('signal-history').append(p);}
 $('paper-history').replaceChildren();for(const t of j.trades.slice(-30).reverse()){const p=document.createElement('p');p.textContent=t.instrument+' · '+t.timeframe+' · '+t.side+' · Entry '+t.entry+' · SL '+t.sl+' · TP '+t.tp+' · '+t.status+(t.exit?' · Exit '+t.exit:'');$('paper-history').append(p);}
}
function recordAnalysis(instrument,timeframe,a){
 const key=journalKey();if(!key)return;const j=readJournal(),price=Number(a.entry),sl=Number(a.stopLoss),tp=Number(a.takeProfit),signal=a.signal;
 if(!['BUY','SELL','WAIT'].includes(signal)||!Number.isFinite(price))return;
 const last=j.history.find(h=>h.instrument===instrument&&h.timeframe===timeframe);
 if(!last||last.signal!==signal){j.history.unshift({instrument,timeframe,signal,entry:price,time:a.analyzedAt||new Date().toISOString()});j.history=j.history.slice(0,200);}
 writeJournal(j);
}
// Sampled-candle paper simulation only. Contract multipliers are assumptions, not broker specifications.
function paperRule(pair){return pair==='XAUUSD'?{count:1,tp:1,sl:3,tf:'M1',contract:100}:pair==='BTCUSD'?{count:2,tp:.2,sl:2,tf:'M1',contract:1}:{count:5,tp:.1,sl:1,tf:'M5',contract:100000};}
function paperCycle(pair,a){
 const key=journalKey();if(!key)return {losses:0,stopped:false,open:0};
 const j=readJournal(),rule=paperRule(pair),price=Number(a.entry),signal=a.signal;
 j.paper=j.paper||{};const state=j.paper[pair]||(j.paper[pair]={losses:0,stopped:false});
 if(!Number.isFinite(price)||price<=0)return {...state,open:0};
 const pnl=t=>{const raw=(price-t.entry)*(t.side==='BUY'?1:-1)*.01*rule.contract;return Number((['USDJPY','USDCHF','USDCAD'].includes(pair)?raw/price:raw).toFixed(4));};
 const open=j.trades.filter(t=>t.paperRule&&t.instrument===pair&&t.status==='OPEN');
 for(const t of open){const profit=pnl(t);if(profit>=rule.tp||profit<=-rule.sl){t.status=profit>=rule.tp?'TP':'SL';t.exit=price;t.profit=Number(profit.toFixed(4));t.closedAt=a.analyzedAt||new Date().toISOString();if(profit<0){state.losses=Math.min(3,state.losses+1);if(state.losses===3)state.stopped=true;}else if(!state.stopped){state.losses=0;}}}
 const remaining=j.trades.filter(t=>t.paperRule&&t.instrument===pair&&t.status==='OPEN').length;
 if(!state.stopped&&['BUY','SELL'].includes(signal)){for(let n=remaining;n<rule.count;n++){j.trades.push({paperRule:true,instrument:pair,timeframe:rule.tf,side:signal,entry:price,lot:.01,status:'OPEN',openedAt:a.analyzedAt||new Date().toISOString()});}}
 const active=j.trades.filter(t=>t.status==='OPEN');const closed=j.trades.filter(t=>t.status!=='OPEN').slice(-200);j.trades=[...closed,...active];writeJournal(j);return {...state,open:j.trades.filter(t=>t.paperRule&&t.instrument===pair&&t.status==='OPEN').length};
}
function paperTickExit(pair,bid,ask){
 if(!monitoring||!Number.isFinite(bid)||!Number.isFinite(ask)||bid<=0||ask<bid)return;
 const key=journalKey();if(!key)return;
 const j=readJournal(),rule=paperRule(pair);j.paper=j.paper||{};
 const state=j.paper[pair]||(j.paper[pair]={losses:0,stopped:false});
 let changed=false;
 for(const t of j.trades.filter(t=>t.paperRule&&t.instrument===pair&&t.status==='OPEN')){
  const price=t.side==='BUY'?bid:ask;
  const raw=(price-t.entry)*(t.side==='BUY'?1:-1)*.01*rule.contract;
  const profit=Number((['USDJPY','USDCHF','USDCAD'].includes(pair)?raw/price:raw).toFixed(4));
  if(profit>=rule.tp||profit<=-rule.sl){
   t.status=profit>=rule.tp?'TP':'SL';t.exit=price;t.profit=profit;t.closedAt=new Date().toISOString();
   if(profit<0){state.losses=Math.min(3,state.losses+1);if(state.losses===3)state.stopped=true;}else if(!state.stopped){state.losses=0;}
   changed=true;
  }
 }
 if(changed)writeJournal(j);
 return {...state,open:j.trades.filter(t=>t.paperRule&&t.instrument===pair&&t.status==='OPEN').length};
}
function paperTickEntry(pair,signal,bid,ask){
 if(!monitoring||!['BUY','SELL'].includes(signal)||!Number.isFinite(bid)||!Number.isFinite(ask)||bid<=0||ask<bid||!journalKey())return;
 const j=readJournal(),rule=paperRule(pair);j.paper=j.paper||{};const state=j.paper[pair]||(j.paper[pair]={losses:0,stopped:false});if(state.stopped)return;
 const open=j.trades.filter(t=>t.paperRule&&t.instrument===pair&&t.status==='OPEN').length,entry=signal==='BUY'?ask:bid;if(open>=rule.count)return;
 for(let n=open;n<rule.count;n++)j.trades.push({paperRule:true,instrument:pair,timeframe:rule.tf,side:signal,entry,lot:.01,status:'OPEN',openedAt:new Date().toISOString()});writeJournal(j);
}
async function signalAlert(instrument,signal){
 const key=instrument+'-'+$('timeframe').value,old=previousSignals.get(key);previousSignals.set(key,signal);
 if(!old||old===signal||signal==='WAIT')return;
 const message=instrument+' changed to '+signal;
 $('signal-alert').textContent=message;
 if(typeof Notification!=='undefined'&&Notification.permission==='granted'){try{const registration=await navigator.serviceWorker?.getRegistration();if(registration)await registration.showNotification('PrimeBot signal',{body:message});}catch(e){console.warn('Notification unavailable',e);}}
}
$('enable-alerts').onclick=async()=>{if(typeof Notification==='undefined'){$('signal-alert').textContent='Browser notifications are not supported on this device.';return;}try{const permission=await Notification.requestPermission();$('signal-alert').textContent=permission==='granted'?'Browser notifications enabled.': 'Browser notifications not enabled. In-app signal alerts remain available.';}catch{$('signal-alert').textContent='Browser notifications unavailable.';}};
$('start-bot').onclick=()=>{
 if(monitoring){stopMonitoring();return;}
 if(!signedInUser||!verifiedAccountId||!brokerSession){$('bot-status').textContent='Verify your broker account first.';return;}
 if(marketBusy){$('bot-status').textContent='Wait for the current analysis to finish.';return;}
 const pair=$('bot-pair').value;if(!monitoredMarkets.includes(pair)){$('bot-status').textContent='Select a trading pair first.';return;}
 monitoring=true;paperSignal=null;let retryDelay=0;const generation=++monitorGeneration;
 if(quoteController&&quotePair!==pair)stopQuotes();if(!quoteController)void startQuotes(pair);
 $('start-bot').querySelector('strong').textContent='STOP';
 $('start-bot').querySelector('small').textContent='Market monitoring';
 $('start-bot').setAttribute('aria-label','Stop market monitoring');
 $('live-status').textContent='MONITORING';
 const cycle=async()=>{
  if(!monitoring||generation!==monitorGeneration)return;
  if(document.hidden){$('bot-status').textContent='Monitoring paused while this page is hidden.';monitorTimer=setTimeout(cycle,10000);return;}
  const run=epoch,timeframe=paperRule(pair).tf;
  try{const state=readJournal().paper?.[pair];if(state?.stopped){paperSignal=null;$('bot-status').textContent='Paper entries stopped after 3 losses. Monitoring remaining positions. No real orders.';}else{const result=await post('/api/exness/analyze',{...brokerSession,instrument:pair,timeframe});if(run===epoch&&monitoring&&generation===monitorGeneration){retryDelay=0;const a=result.analysis;paperSignal={pair,signal:a.signal,time:Date.now()};recordAnalysis(pair,timeframe,a);signalAlert(pair,a.signal);const j=readJournal();const p=j.paper?.[pair]||{losses:0};const open=j.trades.filter(t=>t.paperRule&&t.instrument===pair&&t.status==='OPEN').length;$('bot-status').textContent=pair+' · '+timeframe+' · '+a.signal+' · '+open+' paper positions · Consecutive losses: '+p.losses+' · No real orders.';}}}catch(e){paperSignal=null;if(e.status===429)retryDelay=retryDelay?Math.min(300000,retryDelay*2):120000;if(run===epoch&&monitoring&&generation===monitorGeneration)$('bot-status').textContent=e.message||'Monitoring scan failed.';}
  if(!monitoring||generation!==monitorGeneration)return;
  const wait=retryDelay||Math.max(60000,paperRule(pair).tf==='M5'?300000:60000);$('bot-status').textContent+=' Next check in '+Math.round(wait/1000)+' seconds.';
  monitorTimer=setTimeout(cycle,wait);
 };
 cycle();
};

let quoteController=null;
function stopQuotes(){quoteController?.abort();quoteController=null;quotePair=null;paperSignal=null;$('quote-test').textContent='Test live prices';}
$('quote-test').onclick=()=>{
 if(quoteController){if(monitoring){$('quote-status').textContent='Live prices are used by paper monitoring. Press STOP to end monitoring.';return;}stopQuotes();$('quote-status').textContent='Live-price test stopped.';return;}
 void startQuotes($('bot-pair').value);
};
async function startQuotes(pair){
 if(!brokerSession||!signedInUser||!verifiedAccountId||!monitoredMarkets.includes(pair)){$('quote-status').textContent='Verify your account and select a pair first.';return;}
 const controller=new AbortController();quoteController=controller;quotePair=pair;$('quote-test').textContent='Stop live-price test';$('quote-status').textContent='Connecting to live prices…';
 try{
  let rateRetries=0;
  while(!controller.signal.aborted){
   const token=await signedInUser.getIdToken();
   const response=await fetch(API_BASE+'/api/exness/ticks',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({...brokerSession,instrument:pair}),signal:controller.signal,cache:'no-store'});
   if(!response.ok){const detail=await response.json().catch(()=>({}));if(response.status===429&&rateRetries<3){const seconds=[15,30,60][rateRetries++];$('quote-status').textContent='Exness rate limit reached. Retrying live prices in '+seconds+' seconds…';await new Promise(resolve=>{const timer=setTimeout(()=>{controller.signal.removeEventListener('abort',cancel);resolve();},seconds*1000);const cancel=()=>{clearTimeout(timer);resolve();};controller.signal.addEventListener('abort',cancel,{once:true});if(controller.signal.aborted)cancel();});continue;}throw new Error(response.status===429?'Exness rate limit persists. Stop other market requests and try live prices again later.':detail.error||'Live-price backend unavailable (HTTP '+response.status+').');}
   rateRetries=0;
   if(!response.body)throw new Error('Streaming is unavailable in this browser.');
   $('quote-status').textContent='Connected. Waiting for the first price tick…';const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();let buffer='';
   try{while(true){const part=await reader.read();if(part.done)break;buffer+=part.value;if(buffer.length>65536)throw new Error('Invalid stream frame.');const frames=buffer.split(/\r?\n\r?\n/);buffer=frames.pop();for(const frame of frames){const lines=frame.split(/\r?\n/);const event=lines.find(l=>l.startsWith('event:'))?.slice(6).trim();const data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim()).join('\n');if(!data){if(event==='ready')$('quote-status').textContent='Live-price subscription ready. Waiting for the first tick…';continue;}const m=JSON.parse(data);if(event==='ready')$('quote-status').textContent='Live-price subscription ready. Waiting for the first tick…';if(event==='stream-error')throw new Error(m.message||'Tick subscription failed.');if(event==='heartbeat'&&$('quote-status').textContent.includes('Waiting'))$('quote-status').textContent='Connected. Waiting for the first price tick…';if(event==='tick'){const bid=Number(m.bid),ask=Number(m.ask);if(Number.isFinite(bid)&&Number.isFinite(ask)&&bid>0&&ask>=bid){$('quote-status').textContent=pair+' · BID '+bid+' · ASK '+ask+' · Received '+new Date().toLocaleTimeString()+' · Read-only';if($('bot-pair').value===pair&&monitoring){const state=paperTickExit(pair,bid,ask);if(state?.stopped){paperSignal=null;$('bot-status').textContent='Paper entries stopped after 3 losses. Monitoring '+state.open+' remaining positions. No real orders.';}else if(paperSignal?.pair===pair&&Date.now()-paperSignal.time<70000)paperTickEntry(pair,paperSignal.signal,bid,ask);}}}}}}finally{reader.releaseLock();}
  }
 }catch(e){paperSignal=null;if(!controller.signal.aborted)$('quote-status').textContent=e.message||'Live-price test failed.';}
 finally{if(quoteController===controller)stopQuotes();}
};
$('bot-pair').addEventListener('change',stopQuotes);
let tradesRefreshing=false;async function refreshTrades(){if(!brokerSession||tradesRefreshing)return;const run=epoch;tradesRefreshing=true;try{const result=await post('/api/exness/positions',brokerSession);if(run!==epoch)return;const confirmedAt=Date.parse(result.confirmedAt||'');if(!Number.isFinite(confirmedAt)||Date.now()-confirmedAt>30000||confirmedAt>Date.now()+5000)throw new Error('Exness snapshot is not current. Waiting for a fresh confirmation.');const state=result.accountState||{};$('balance').textContent=state.balance??'—';$('equity').textContent=state.equity??'—';$('currency').textContent=$('currency').textContent||'USD';$('account-meta').textContent='Exness account '+verifiedAccountId+' · Confirmed '+new Date(confirmedAt).toLocaleTimeString();$('open-trades').replaceChildren();for(const p of result.positions){const card=document.createElement('article');for(const [label,value] of [['Position ID',p.positionId],['Symbol',p.symbol],['Direction',p.side],['Entry',p.entry],['Current price',p.currentPrice],['Volume',p.volume],['Floating P/L',p.profit],['Commission',p.commission],['Swap',p.swap],['Stop loss',p.stopLossPrice],['Take profit',p.takeProfitPrice],['Broker state',p.state]]){const row=document.createElement('p');row.textContent=label+': '+(value??'—');card.append(row);}$('open-trades').append(card);}$('trades-status').textContent=result.positions.length+' open Exness positions · Confirmed '+new Date(confirmedAt).toLocaleTimeString();}catch(e){if(run===epoch){$('balance').textContent=$('equity').textContent='—';$('account-meta').textContent='Exness data unavailable · waiting for confirmation';$('open-trades').replaceChildren();$('trades-status').textContent='No current Exness confirmation: '+e.message;}}finally{tradesRefreshing=false;}}$('refresh-trades').onclick=refreshTrades;
setInterval(()=>{if(signedInUser&&brokerSession&&verifiedAccountId){refreshTrades();refreshBackgroundStatus();}},15000);


const scanPause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function scanMarket(instrument,timeframe,run,row){
 for(let attempt=0;attempt<4;attempt++){
  if(run!==epoch)throw new Error('Scan cancelled.');
  try{return await post('/api/exness/analyze',{...brokerSession,instrument,timeframe});}
  catch(e){
   if(e.status!==429||attempt===3)throw e;
   const delay=5000*Math.pow(2,attempt);
   row.textContent=instrument+' · Waiting for Exness rate limit · Retry '+(attempt+1)+'/3…';
   $('market-scan-status').textContent='Waiting for API rate limit before retrying '+instrument+'…';
   await scanPause(delay);
  }
 }
}
$('scan-markets').onclick=async()=>{
 if(marketBusy||!signedInUser||!verifiedAccountId||!brokerSession)return;
 const run=epoch,button=$('scan-markets'),results=$('market-results'),timeframe=$('timeframe').value,total=monitoredMarkets.length,limited=[];
 setMarketBusy(true);button.textContent='Scanning…';results.replaceChildren();let ok=0,failed=0;
 for(const instrument of monitoredMarkets){
  if(run!==epoch)break;
  if(ok+failed>0)await scanPause(4000);
  if(run!==epoch)break;
  $('market-scan-status').textContent='Analysing '+instrument+' ('+(ok+failed+1)+'/'+total+')…';
  const row=document.createElement('p');row.textContent=instrument+': checking…';results.append(row);
  try{
   const result=await scanMarket(instrument,timeframe,run,row);
   if(run!==epoch)break;
   const a=result.analysis;ok++;recordAnalysis(instrument,timeframe,a);signalAlert(instrument,a.signal);
   row.textContent=instrument+' · '+a.signal+' · Entry '+a.entry+' · SL '+(a.stopLoss??'—')+' · TP '+(a.takeProfit??'—')+' · Checked '+(a.analyzedAt??'time unavailable');
  }catch(e){if(run!==epoch)break;failed++;row.textContent=instrument+' · '+(e.status===429?'Rate limited; queued for second round':e.message||'Analysis unavailable');if(e.status===429)limited.push({instrument,row});}
 }
 if(run===epoch&&limited.length){
  $('market-scan-status').textContent='Cooling down before retrying '+limited.length+' rate-limited market(s)…';
  await scanPause(15000);
  for(const {instrument,row} of limited){
   if(run!==epoch)break;
   try{
    const result=await scanMarket(instrument,timeframe,run,row);
    if(run!==epoch)break;
    const a=result.analysis;ok++;failed--;recordAnalysis(instrument,timeframe,a);signalAlert(instrument,a.signal);
    row.textContent=instrument+' · '+a.signal+' · Entry '+a.entry+' · SL '+(a.stopLoss??'—')+' · TP '+(a.takeProfit??'—')+' · Checked '+(a.analyzedAt??'time unavailable');
   }catch(e){if(run!==epoch)break;row.textContent=instrument+' · '+(e.status===429?'Exness rate limit persists; retry later':e.message||'Analysis unavailable');}
   if(run===epoch)await scanPause(4000);
  }
 }
 if(run===epoch){$('market-scan-status').textContent=ok+' of '+total+' markets analysed · '+failed+' unavailable · '+timeframe+'. No orders placed.';}if(run===epoch||signedInUser){setMarketBusy(false);button.textContent='Analyse all 9 markets';}
};
