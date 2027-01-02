import {test} from "node:test";
import assert from "node:assert/strict";
import {analyzeCandles, analyzeMultiTimeframe} from "./strategy.mjs";

function candles(closes) {
  return closes.map((close,i)=>({time:new Date(Date.UTC(2026,0,1,0,i)).toISOString(),open:close,high:close+0.5,low:close-0.5,close}));
}
test("requires enough valid completed candles",()=>assert.throws(()=>analyzeCandles(candles([1,2,3]),"M15")));
test("returns a valid non-executing analysis",()=>{
  const prices=Array.from({length:80},(_,i)=>100+i*0.05+Math.sin(i/4)*0.2);
  const result=analyzeCandles(candles(prices),"M15");
  assert.equal(result.execution,"disabled");
  assert.equal(result.timeframe,"M15");
  assert.ok(["BUY","SELL","WAIT"].includes(result.signal));
  assert.ok(result.completedCandles===79);
});

import {readFileSync} from "node:fs";
const source=readFileSync(new URL("./auth.js",import.meta.url),"utf8");
const rulesSource=source.slice(source.indexOf("function paperRule"),source.indexOf("async function signalAlert"));
function engine(){let saved=null;const readJournal=()=>saved||{history:[],trades:[]};const writeJournal=j=>{saved=JSON.parse(JSON.stringify(j));};const fn=new Function("journalKey","readJournal","writeJournal",rulesSource+";return {paperRule,paperCycle};")(()=> "test",readJournal,writeJournal);return {...fn,get journal(){return saved;}};}
test("paper rules use requested timeframes, counts and thresholds",()=>{const e=engine();assert.deepEqual([e.paperRule("EURUSD").count,e.paperRule("XAUUSD").count,e.paperRule("BTCUSD").count],[5,1,2]);assert.equal(e.paperRule("EURUSD").tf,"M5");assert.equal(e.paperRule("XAUUSD").tf,"M1");assert.equal(e.paperRule("BTCUSD").tf,"M1");assert.equal(e.paperRule("XAUUSD").sl,3);assert.equal(e.paperRule("BTCUSD").tp,.2);});
test("paper cycle opens only configured positions and stops after three losses",()=>{const e=engine();const a=entry=>({entry,signal:"BUY"});assert.equal(e.paperCycle("EURUSD",a(1.1)).open,5);const result=e.paperCycle("EURUSD",a(1.099));assert.equal(result.stopped,true);assert.equal(result.losses,3);assert.equal(e.journal.trades.filter(t=>t.status==="SL").length,5);assert.equal(e.paperCycle("EURUSD",a(1.1)).open,0);});
test("WAIT never opens paper positions",()=>{const e=engine();assert.equal(e.paperCycle("XAUUSD",{entry:2500,signal:"WAIT"}).open,0);});

test("gold paper trade closes at profit target and re-enters",()=>{const e=engine();e.paperCycle("XAUUSD",{entry:2500,signal:"BUY"});const p=e.paperCycle("XAUUSD",{entry:2501.1,signal:"BUY"});assert.equal(p.open,1);assert.equal(e.journal.trades[0].status,"TP");assert.ok(e.journal.trades[0].profit>=1);});
test("bitcoin opens two positions and WAIT does not replace closed positions",()=>{const e=engine();assert.equal(e.paperCycle("BTCUSD",{entry:100000,signal:"SELL"}).open,2);assert.equal(e.paperCycle("BTCUSD",{entry:99970,signal:"WAIT"}).open,0);});

test("live paper entries use executable ask and bid and obey position limits",()=>{let saved=null;const read=()=>saved||{history:[],trades:[]};const write=j=>{saved=JSON.parse(JSON.stringify(j));};const e=new Function("journalKey","readJournal","writeJournal","monitoring",rulesSource+";return {paperTickEntry,paperTickExit};")(()=> "test",read,write,true);e.paperTickEntry("EURUSD","BUY",1.1,1.1002);assert.equal(saved.trades.length,5);assert.ok(saved.trades.every(t=>t.entry===1.1002));e.paperTickEntry("EURUSD","BUY",1.1,1.1002);assert.equal(saved.trades.length,5);const state=e.paperTickExit("EURUSD",1.099,1.0992);assert.equal(state.stopped,true);assert.equal(state.open,0);e.paperTickEntry("EURUSD","BUY",1.1,1.1002);assert.equal(saved.trades.length,5);});
test("WAIT and invalid spreads cannot open live paper positions",()=>{let saved=null;const e=new Function("journalKey","readJournal","writeJournal","monitoring",rulesSource+";return {paperTickEntry};")(()=> "test",()=>saved||{history:[],trades:[]},j=>{saved=j;},true);e.paperTickEntry("XAUUSD","WAIT",2500,2501);e.paperTickEntry("XAUUSD","BUY",2501,2500);assert.equal(saved,null);});

test("restored M1 scalping strategy evaluates EMA and RSI without higher timeframes", () => {
  const rising = (count, step) => Array.from({length:count+1},(_,i)=>{
    const close = 1 + i*step;
    return {time:new Date(Date.now()-(count-i)*60000).toISOString(),open:close-step/3,high:close+step/2,low:close-step/2,close};
  });
  const entry = Array.from({length:30},(_,i)=>{
    const close=1+i*0.00002;
    return {time:new Date(Date.now()-(30-i)*60000).toISOString(),open:close-0.000005,high:close+0.00004,low:close-0.00004,close};
  });
  entry[29]={time:new Date(Date.now()-60000).toISOString(),open:1.00102,high:1.00125,low:1.0010,close:1.00123};
  entry.push({time:new Date().toISOString(),open:1.00123,high:1.0013,low:1.0012,close:1.00123});
  const result=analyzeMultiTimeframe({trendCandles:rising(200,0.0001),setupCandles:rising(50,0.0001),entryCandles:entry});
  assert.equal(result.strategy,"EMA9_21_RSI14_SCALPING");
  assert.ok(["BUY","SELL","WAIT"].includes(result.signal),JSON.stringify(result));
  assert.ok(Array.isArray(result.candlePatterns));
  assert.ok(Array.isArray(result.chartPatterns));
  assert.ok(["BULLISH_HH_HL","BEARISH_LH_LL","MIXED_OR_RANGE"].includes(result.marketStructure));
  assert.equal(result.fakeout,"BEAR_TRAP_OR_UPSIDE_FAKEOUT");
  assert.equal(result.timeframe,"M1","Signal analysis must stay on the entry timeframe.");
});


test("entry signal and every pattern checker operate on M1 without higher-timeframe candles", () => {
  const now = Date.now();
  const rows = Array.from({length: 40}, (_, i) => {
    const close = 100 + i * 0.2;
    return {time: new Date(now - (39-i)*60000).toISOString(), open: close - 0.08, high: close + 0.12, low: close - 0.12, close};
  });
  const result = analyzeMultiTimeframe({entryCandles: rows});
  assert.equal(result.timeframe, "M1");
  assert.equal(result.signal, "WAIT","A one-directional run with RSI above the original 75 ceiling must not force an entry.");
  assert.equal(result.strategy, "EMA9_21_RSI14_SCALPING");
  assert.ok(Number.isFinite(result.atr));
  assert.ok(Array.isArray(result.candlePatterns));
  assert.ok(Array.isArray(result.chartPatterns));
  assert.ok(Array.isArray(result.reversalPatterns));
});
