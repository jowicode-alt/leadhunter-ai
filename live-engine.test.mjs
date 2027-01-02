import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLiveEntryPlan, chooseTrendDirection, LIVE_INSTRUMENT_RULES } from "./live-engine.mjs";

const fx = {
  contract_size: "100000", point_digits: 5,
  base_currency: "EUR", quote_currency: "USD", calc_mode: "forex",
  volume_min: "0.01", volume_max: "100", volume_step: "0.01"
};
const analysis = { ema9: 1.101, ema21: 1.100, rsi: 58 };
const base = {
  instrument: "EURUSD", analysis, positions: [],
  accountCurrency: "USD", accountTradeMode: "full", accountStatus: "active",
  instrumentTradeMode: "full", conditions: fx, bid: 1.1000, ask: 1.1002
};

test("live instrument schedule and exposure caps match the requested policy", () => {
  for (const pair of ["EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","USDCAD","NZDUSD"]) {
    assert.deepEqual(LIVE_INSTRUMENT_RULES[pair], { timeframe: "M5", maxPositions: 5, volume: "0.01" });
  }
  assert.deepEqual(LIVE_INSTRUMENT_RULES.XAUUSD, { timeframe: "M1", maxPositions: 1, volume: "0.01" });
  assert.deepEqual(LIVE_INSTRUMENT_RULES.BTCUSD, { timeframe: "M1", maxPositions: 2, volume: "0.01" });
});

test("trend direction follows EMA alignment with RSI confirmation", () => {
  assert.equal(chooseTrendDirection(analysis), "buy");
  assert.equal(chooseTrendDirection({ ema9: 1.09, ema21: 1.10, rsi: 42 }), "sell");
  assert.equal(chooseTrendDirection({ ema9: 1.09, ema21: 1.10, rsi: 78 }), null);
  assert.equal(chooseTrendDirection({ ema9: 1.1, ema21: 1.1, rsi: 55 }), null);
});

test("FX entry plan creates five 0.01-lot orders with broker SL and TP", () => {
  const plan = buildLiveEntryPlan(base);
  assert.equal(plan.allowed, true);
  assert.equal(plan.timeframe, "M5");
  assert.equal(plan.orders.length, 5);
  assert.ok(plan.orders.every(o => o.side === "buy" && o.volume === "0.01"));
  assert.ok(plan.orders.every(o => o.stop_loss_price && o.take_profit_price));
  assert.ok(plan.orders.every(o => o.configuredMaxLossUsd === 1 && o.configuredProfitTargetUsd === 0.1));
});

test("position caps, opposing exposure, pending operations and loss lockout fail closed", () => {
  const five = Array.from({length:5},(_,i)=>({instrument:"EURUSD",direction:"buy",positionId:String(i)}));
  assert.equal(buildLiveEntryPlan({...base,positions:five}).orders.length,0);
  assert.equal(buildLiveEntryPlan({...base,positions:[{instrument:"EURUSD",direction:"sell"}]}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,pendingOperation:true}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,lossStreak:3}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,entryLocked:true}).allowed,false);
});

test("gold and bitcoin use their own cash risk and profit targets", () => {
  const gold = buildLiveEntryPlan({
    ...base, instrument:"XAUUSD",
    conditions:{contract_size:"100",point_digits:2,base_currency:"XAU",quote_currency:"USD",calc_mode:"cfd",volume_min:"0.01",volume_max:"100",volume_step:"0.01"},
    bid:2050,ask:2050.2
  });
  assert.equal(gold.orders.length,1);
  assert.equal(gold.orders[0].configuredMaxLossUsd,3);
  assert.equal(gold.orders[0].configuredProfitTargetUsd,1);
  const btc = buildLiveEntryPlan({
    ...base, instrument:"BTCUSD",
    conditions:{contract_size:"1",point_digits:2,base_currency:"BTC",quote_currency:"USD",calc_mode:"cfd",volume_min:"0.01",volume_max:"100",volume_step:"0.01"},
    bid:90000,ask:90010
  });
  assert.equal(btc.orders.length,2);
  assert.equal(btc.orders[0].configuredMaxLossUsd,2);
  assert.equal(btc.orders[0].configuredProfitTargetUsd,0.2);
});

test("invalid quotes and unsupported account currencies cannot produce an order", () => {
  assert.equal(buildLiveEntryPlan({...base,ask:0}).allowed,false);
  assert.equal(buildLiveEntryPlan({...base,accountCurrency:"EUR"}).allowed,false);
});


test("account-wide cap limits new orders to ten total positions across instruments", () => {
  const nine = Array.from({length:9},(_,i)=>({instrument:i<4?"GBPUSD":"USDJPY",direction:"buy",positionId:String(i)}));
  const plan = buildLiveEntryPlan({...base,positions:nine,globalMaxPositions:10});
  assert.equal(plan.orders.length,1);
  const ten = [...nine,{instrument:"XAUUSD",direction:"buy",positionId:"10"}];
  assert.equal(buildLiveEntryPlan({...base,positions:ten,globalMaxPositions:10}).orders.length,0);
});
