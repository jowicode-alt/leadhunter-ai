import {test} from "node:test";
import assert from "node:assert/strict";
import {analyzeCandles} from "./strategy.mjs";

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
const rulesSource=source.slice(source.indexOf("function paperRule"),source.indexOf("function signalAlert"));
function engine(){let saved=null;const readJournal=()=>saved||{history:[],trades:[]};const writeJournal=j=>{saved=JSON.parse(JSON.stringify(j));};const fn=new Function("journalKey","readJournal","writeJournal",rulesSource+";return {paperRule,paperCycle};")(()=> "test",readJournal,writeJournal);return {...fn,get journal(){return saved;}};}
test("paper rules use requested timeframes, counts and thresholds",()=>{const e=engine();assert.deepEqual([e.paperRule("EURUSD").count,e.paperRule("XAUUSD").count,e.paperRule("BTCUSD").count],[5,1,2]);assert.equal(e.paperRule("EURUSD").tf,"M5");assert.equal(e.paperRule("XAUUSD").tf,"M1");assert.equal(e.paperRule("BTCUSD").tf,"M1");assert.equal(e.paperRule("XAUUSD").sl,3);assert.equal(e.paperRule("BTCUSD").tp,.2);});
test("paper cycle opens only configured positions and stops after three losses",()=>{const e=engine();const a=entry=>({entry,signal:"BUY"});assert.equal(e.paperCycle("EURUSD",a(1.1)).open,5);const result=e.paperCycle("EURUSD",a(1.099));assert.equal(result.stopped,true);assert.equal(result.losses,3);assert.equal(e.journal.trades.filter(t=>t.status==="SL").length,3);assert.equal(e.paperCycle("EURUSD",a(1.1)).open,2);});
test("WAIT never opens paper positions",()=>{const e=engine();assert.equal(e.paperCycle("XAUUSD",{entry:2500,signal:"WAIT"}).open,0);});
