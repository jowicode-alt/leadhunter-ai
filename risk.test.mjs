import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateStopLossPrice, configuredLossUsd, calculateTakeProfitPrice, configuredProfitUsd, calculateTrailingStopPrice } from "./risk.mjs";

const conditions = (overrides = {}) => ({
  contract_size: "100000", point_digits: 5,
  base_currency: "EUR", quote_currency: "USD", calc_mode: "forex",
  ...overrides
});

test("cash risk policy matches the configured instruments", () => {
  assert.equal(configuredLossUsd("EURUSD"), 1);
  assert.equal(configuredLossUsd("XAUUSD"), 3);
  assert.equal(configuredLossUsd("BTCUSD"), 2);
  assert.equal(configuredLossUsd("UNKNOWN"), null);
});

test("major FX stop prices limit the 0.01 lot cash risk to one USD", () => {
  const buy = calculateStopLossPrice({
    instrument: "EURUSD", side: "buy", volume: "0.01", accountCurrency: "USD",
    conditions: conditions(), bid: 1.1000, ask: 1.1002
  });
  const sell = calculateStopLossPrice({
    instrument: "EURUSD", side: "sell", volume: "0.01", accountCurrency: "USD",
    conditions: conditions(), bid: 1.1000, ask: 1.1002
  });
  assert.equal(buy.stopLossPrice, "1.09920");
  assert.equal(sell.stopLossPrice, "1.10100");
  assert.equal(buy.riskUsd, 1);
});

test("USDJPY converts JPY quote value to USD using side-specific Forex rates", () => {
  const c = conditions({ base_currency: "USD", quote_currency: "JPY" });
  const buy = calculateStopLossPrice({
    instrument: "USDJPY", side: "buy", volume: "0.01", accountCurrency: "USD",
    conditions: c, bid: 150, ask: 150.02
  });
  const sell = calculateStopLossPrice({
    instrument: "USDJPY", side: "sell", volume: "0.01", accountCurrency: "USD",
    conditions: c, bid: 150, ask: 150.02
  });
  assert.ok(Number(buy.stopLossPrice) >= 149.87 && Number(buy.stopLossPrice) <= 149.87001);
  assert.ok(Number(sell.stopLossPrice) >= 150.15 && Number(sell.stopLossPrice) <= 150.15002);
});

test("gold and bitcoin apply their own cash stop limits", () => {
  const gold = calculateStopLossPrice({
    instrument: "XAUUSD", side: "buy", volume: "0.01", accountCurrency: "USD",
    conditions: conditions({ base_currency: "XAU", quote_currency: "USD", contract_size: "100", point_digits: 2 }),
    bid: 2050, ask: 2050.2
  });
  const bitcoin = calculateStopLossPrice({
    instrument: "BTCUSD", side: "sell", volume: "0.01", accountCurrency: "USD",
    conditions: conditions({ base_currency: "BTC", quote_currency: "USD", contract_size: "1", point_digits: 2 }),
    bid: 90000, ask: 90010
  });
  assert.equal(gold.stopLossPrice, "2047.20");
  assert.equal(bitcoin.stopLossPrice, "90200.00");
  assert.equal(gold.riskUsd, 3);
  assert.equal(bitcoin.riskUsd, 2);
});

test("rejects unsupported account currencies and invalid or unsafe prices", () => {
  const base = {
    instrument: "EURUSD", side: "buy", volume: "0.01", accountCurrency: "EUR",
    conditions: conditions(), bid: 1.1, ask: 1.1002
  };
  assert.throws(() => calculateStopLossPrice(base), /USD-denominated/);
  assert.throws(() => calculateStopLossPrice({ ...base, accountCurrency: "USD", bid: 1.1, ask: 1.1015 }), /inside the current spread/);
  assert.throws(() => calculateStopLossPrice({ ...base, accountCurrency: "USD", conditions: conditions({ contract_size: null }) }), /valid volume/);
});


test("cash profit targets match the requested per-instrument amounts", () => {
  for (const pair of ["EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","USDCAD","NZDUSD"]) {
    assert.equal(configuredProfitUsd(pair), 0.10);
  }
  assert.equal(configuredProfitUsd("XAUUSD"), 1);
  assert.equal(configuredProfitUsd("BTCUSD"), 0.20);
  assert.equal(configuredProfitUsd("UNKNOWN"), null);
});

test("FX take-profit prices target ten cents at 0.01 lot", () => {
  const buy = calculateTakeProfitPrice({
    instrument:"EURUSD", side:"buy", volume:"0.01", accountCurrency:"USD",
    conditions:conditions(), bid:1.1000, ask:1.1002
  });
  const sell = calculateTakeProfitPrice({
    instrument:"EURUSD", side:"sell", volume:"0.01", accountCurrency:"USD",
    conditions:conditions(), bid:1.1000, ask:1.1002
  });
  assert.equal(buy.takeProfitPrice,"1.10030");
  assert.equal(sell.takeProfitPrice,"1.09990");
  assert.equal(buy.targetUsd,0.10);
});

test("gold and bitcoin take-profit prices use their separate cash targets", () => {
  const gold = calculateTakeProfitPrice({
    instrument:"XAUUSD", side:"buy", volume:"0.01", accountCurrency:"USD",
    conditions:conditions({base_currency:"XAU",quote_currency:"USD",contract_size:"100",point_digits:2}),
    bid:2050, ask:2050.2
  });
  const bitcoin = calculateTakeProfitPrice({
    instrument:"BTCUSD", side:"sell", volume:"0.01", accountCurrency:"USD",
    conditions:conditions({base_currency:"BTC",quote_currency:"USD",contract_size:"1",point_digits:2}),
    bid:90000, ask:90010
  });
  assert.equal(gold.takeProfitPrice,"2051.20");
  assert.equal(bitcoin.takeProfitPrice,"89980.00");
  assert.equal(gold.targetUsd,1);
  assert.equal(bitcoin.targetUsd,0.20);
});

test("take-profit rejects unsupported account currencies and invalid quotes", () => {
  const base={instrument:"EURUSD",side:"buy",volume:"0.01",accountCurrency:"USD",conditions:conditions(),bid:1.1,ask:1.1002};
  assert.throws(()=>calculateTakeProfitPrice({...base,accountCurrency:"EUR"}),/USD-denominated/);
  assert.throws(()=>calculateTakeProfitPrice({...base,bid:0,ask:1.1}),/valid volume/);
});


test("trailing stop activates at half target and trails by one quarter for all instruments", () => {
  const cases = [
    ["EURUSD", 0.10, conditions(), 1.1002, 1.1008, 1.10078, 1.10098],
    ["XAUUSD", 1, conditions({base_currency:"XAU",quote_currency:"USD",contract_size:"100",point_digits:2}), 2050.2, 2051, 2050.9, 2051.1],
    ["BTCUSD", 0.20, conditions({base_currency:"BTC",quote_currency:"USD",contract_size:"1",point_digits:2}), 90010, 90040, 90039, 90041]
  ];
  for (const [instrument, target, c, entry, peak, bid, ask] of cases) {
    assert.equal(configuredProfitUsd(instrument), target);
    const result = calculateTrailingStopPrice({
      instrument, side:"buy", volume:"0.01", accountCurrency:"USD",
      conditions:c, openPrice:entry, bestPrice:peak, bid, ask
    });
    assert.equal(result.active, true, instrument);
    assert.ok(Number(result.stopLossPrice) < bid, instrument);
    assert.equal(result.activationUsd, target * 0.5);
  }
});

test("trailing stop waits for activation and never places a stop through market", () => {
  const base = {
    instrument:"EURUSD", side:"buy", volume:"0.01", accountCurrency:"USD",
    conditions:conditions(), openPrice:1.1002, bestPrice:1.10022, bid:1.1004, ask:1.1006
  };
  assert.equal(calculateTrailingStopPrice(base).active, false);
  assert.throws(() => calculateTrailingStopPrice({...base, accountCurrency:"EUR"}), /USD-denominated/);
});
