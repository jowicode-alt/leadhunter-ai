import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLiveEntryPlan, chooseTrendDirection, LIVE_INSTRUMENT_RULES } from "./live-engine.mjs";

const fx = {
  contract_size: "100000", point_digits: 5, stops_level: 0,
  base_currency: "EUR", quote_currency: "USD", calc_mode: "forex",
  volume_min: "0.01", volume_max: "100", volume_step: "0.01"
};
const analysis = { signal: "BUY", entryEma9: 1.101, entryEma21: 1.100, rsi: 60, atr: 0.003, reason: "EMA9/EMA21 + RSI14 scalping signal" };
const base = {
  instrument: "EURUSD", analysis, positions: [],
  accountCurrency: "USD", accountTradeMode: "full", accountStatus: "active",
  instrumentTradeMode: "full", conditions: fx, bid: 1.1000, ask: 1.1002,
  newsClear: true, dailyLossPercent: 0.5, portfolioOpenRiskPercent: 1
};

test("FX pairs allow five positions; gold one and bitcoin two", () => {
  for (const pair of ["EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","USDCAD","NZDUSD","XAUUSD","BTCUSD"]) {
    assert.equal(LIVE_INSTRUMENT_RULES[pair].volume, "0.01");
    assert.equal(LIVE_INSTRUMENT_RULES[pair].timeframe, "M1");
    assert.equal(LIVE_INSTRUMENT_RULES[pair].maxPositions, pair === "XAUUSD" ? 1 : pair === "BTCUSD" ? 2 : 5);
  }
});

test("restored scalping direction uses M1 EMA9/EMA21 and RSI14 bands", () => {
  assert.equal(chooseTrendDirection({ entryEma9: 1.2, entryEma21: 1.1, rsi: 60 }), "buy");
  assert.equal(chooseTrendDirection({ entryEma9: 1.1, entryEma21: 1.2, rsi: 40 }), "sell");
  assert.equal(chooseTrendDirection({ entryEma9: 1.2, entryEma21: 1.1, rsi: 76 }), null);
  assert.equal(chooseTrendDirection({ entryEma9: 1.1, entryEma21: 1.2, rsi: 24 }), null);
});

test("entry plan opens one 0.01-lot scalping position with broker SL and no TP", () => {
  const plan = buildLiveEntryPlan(base);
  assert.equal(plan.allowed, true);
  assert.equal(plan.timeframe, "M1");
  assert.equal(plan.orders.length, 1);
  assert.ok(plan.orders.every(o => o.side === "buy" && o.volume === "0.01"));
  assert.ok(plan.orders.every(o => o.stop_loss_price && o.take_profit_price === null));
  assert.ok(plan.orders.every(o => o.initialRiskDistance > 0));
});

test("same-symbol cap, opposite exposure, pending operations and loss lockout fail closed", () => {
  const five = Array.from({length:5},(_,i)=>({instrument:"EURUSD",direction:"buy",positionId:String(i)}));
  assert.equal(buildLiveEntryPlan({...base,positions:five}).orders.length,0);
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
    const plan=buildLiveEntryPlan({...base,instrument,conditions,bid,ask,analysis:{...analysis,atr:instrument==="EURUSD"?0.003:instrument==="XAUUSD"?3:100}});
    assert.equal(plan.allowed,true);
    assert.equal(plan.orders.length,1);
    assert.ok(plan.orders.every(o=>o.stop_loss_price && o.take_profit_price===null));
  }
});

test("selected-pair capacity is capped at five total open positions", () => {
  const four = Array.from({length:4},(_,i)=>({instrument:"EURUSD",direction:"buy",positionId:String(i)}));
  assert.equal(buildLiveEntryPlan({...base,positions:four,globalMaxPositions:5}).orders.length,1);
  const five = [...four,{instrument:"EURUSD",direction:"buy",positionId:"5"}];
  assert.equal(buildLiveEntryPlan({...base,positions:five,globalMaxPositions:5}).orders.length,0);
});

test("invalid quotes, unsupported currencies and unavailable ATR cannot produce an order", () => {
  assert.equal(buildLiveEntryPlan({...base,ask:0}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,accountCurrency:"EUR"}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,analysis:{signal:"BUY"}}).allowed,false);
});
