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
