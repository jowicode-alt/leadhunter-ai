import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLiveEntryPlan, chooseTrendDirection, LIVE_INSTRUMENT_RULES } from "./live-engine.mjs";

const fx = {
  contract_size: "100000", point_digits: 5, stops_level: 0,
  base_currency: "EUR", quote_currency: "USD", calc_mode: "forex",
  volume_min: "0.01", volume_max: "100", volume_step: "0.01"
};
const analysis = { signal: "BUY", atr: 0.001, reason: "TREND_PULLBACK_MOMENTUM confirmed" };
const base = {
  instrument: "EURUSD", analysis, positions: [],
  accountCurrency: "USD", accountTradeMode: "full", accountStatus: "active",
  instrumentTradeMode: "full", conditions: fx, bid: 1.1000, ask: 1.1002,
  newsClear: true, dailyLossPercent: 0.5, portfolioOpenRiskPercent: 1
};

test("all nine instruments use 0.01 lots and a two-position symbol cap", () => {
  for (const pair of ["EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","USDCAD","NZDUSD","XAUUSD","BTCUSD"]) {
    assert.deepEqual(LIVE_INSTRUMENT_RULES[pair], { timeframe: "M1", maxPositions: 2, volume: "0.01" });
  }
});

test("direction is taken only from the confirmed multi-timeframe signal", () => {
  assert.equal(chooseTrendDirection({ signal: "BUY" }), "buy");
  assert.equal(chooseTrendDirection({ signal: "SELL" }), "sell");
  assert.equal(chooseTrendDirection({ signal: "WAIT" }), null);
  assert.equal(chooseTrendDirection({ ema9: 1.2, ema21: 1.1, rsi: 60 }), null);
});

test("entry plan opens no more than two 0.01-lot positions with broker SL and no TP", () => {
  const plan = buildLiveEntryPlan(base);
  assert.equal(plan.allowed, true);
  assert.equal(plan.timeframe, "M1");
  assert.equal(plan.orders.length, 2);
  assert.ok(plan.orders.every(o => o.side === "buy" && o.volume === "0.01"));
  assert.ok(plan.orders.every(o => o.stop_loss_price && o.take_profit_price === null));
  assert.ok(plan.orders.every(o => o.initialRiskDistance > 0));
});

test("same-symbol cap, opposite exposure, pending operations and loss lockout fail closed", () => {
  const two = Array.from({length:2},(_,i)=>({instrument:"EURUSD",direction:"buy",positionId:String(i)}));
  assert.equal(buildLiveEntryPlan({...base,positions:two}).orders.length,0);
  assert.equal(buildLiveEntryPlan({...base,positions:[{instrument:"EURUSD",direction:"sell"}]}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,pendingOperation:true}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,lossStreak:3}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,entryLocked:true}).allowed,false);
});

test("news, daily loss and portfolio risk safeguards block entries when not verified", () => {
  assert.equal(buildLiveEntryPlan({...base,newsClear:false}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,dailyLossPercent:null}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,dailyLossPercent:3}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,portfolioOpenRiskPercent:null}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,portfolioOpenRiskPercent:2}).allowed,false);
});

test("all nine instruments use the same initial ATR stop policy without fixed take profit", () => {
  const instruments = [
    ["EURUSD", fx, 1.1, 1.1002],
    ["XAUUSD", { ...fx, contract_size:"100", point_digits:2, base_currency:"XAU", quote_currency:"USD", calc_mode:"cfd" }, 2050,2050.2],
    ["BTCUSD", { ...fx, contract_size:"1", point_digits:2, base_currency:"BTC", quote_currency:"USD", calc_mode:"cfd" }, 90000,90010]
  ];
  for (const [instrument,conditions,bid,ask] of instruments) {
    const plan=buildLiveEntryPlan({...base,instrument,conditions,bid,ask,analysis:{...analysis,atr:instrument==="EURUSD"?0.001:instrument==="XAUUSD"?1:100}});
    assert.equal(plan.allowed,true);
    assert.equal(plan.orders.length,2);
    assert.ok(plan.orders.every(o=>o.stop_loss_price && o.take_profit_price===null));
  }
});

test("account-wide cap limits total open positions to ten", () => {
  const nine = Array.from({length:9},(_,i)=>({instrument:i<4?"GBPUSD":"USDJPY",direction:"buy",positionId:String(i)}));
  assert.equal(buildLiveEntryPlan({...base,positions:nine,globalMaxPositions:10}).orders.length,1);
  const ten = [...nine,{instrument:"XAUUSD",direction:"buy",positionId:"10"}];
  assert.equal(buildLiveEntryPlan({...base,positions:ten,globalMaxPositions:10}).orders.length,0);
});

test("invalid quotes, unsupported currencies and unavailable ATR cannot produce an order", () => {
  assert.equal(buildLiveEntryPlan({...base,ask:0}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,accountCurrency:"EUR"}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,analysis:{signal:"BUY"}}).allowed,false);
});
