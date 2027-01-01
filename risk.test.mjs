import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateStopLossPrice, configuredLossUsd } from "./risk.mjs";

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
