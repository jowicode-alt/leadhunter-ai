import { test } from "node:test";
import assert from "node:assert/strict";
import { validateInstrumentVolume, extractCurrentBidAsk } from "./worker.js";

const conditions = {
  volume_min: "0.01",
  volume_max: "100",
  volume_step: "0.01"
};

test("accepts a volume inside Exness min/max and step", () => {
  assert.equal(validateInstrumentVolume("0.01", conditions), true);
  assert.equal(validateInstrumentVolume("0.10", conditions), true);
  assert.equal(validateInstrumentVolume("1", conditions), true);
});

test("rejects a volume outside Exness limits or off step", () => {
  assert.equal(validateInstrumentVolume("0.00", conditions), false);
  assert.equal(validateInstrumentVolume("0.005", conditions), false);
  assert.equal(validateInstrumentVolume("100.01", conditions), false);
});

test("rejects missing, malformed or excessive-precision conditions", () => {
  assert.equal(validateInstrumentVolume("0.01", {}), false);
  assert.equal(validateInstrumentVolume("abc", conditions), false);
  assert.equal(validateInstrumentVolume("0.0000000000001", conditions), false);
});


test("accepts fresh Exness bid and ask candle data", () => {
  const now = Date.parse("2027-01-01T12:00:30.000Z");
  const quote = extractCurrentBidAsk({
    candles: [{
      time: "2027-01-01T12:00:00.000Z",
      bid: { close: 1.1000 },
      ask: { close: 1.1002 }
    }]
  }, now);
  assert.equal(quote.bid, 1.1);
  assert.equal(quote.ask, 1.1002);
});

test("rejects stale, incomplete or crossed Exness quotes", () => {
  const now = Date.parse("2027-01-01T12:00:30.000Z");
  assert.throws(() => extractCurrentBidAsk({ candles: [{ time: "2027-01-01T11:55:00.000Z", bid: { close: 1.1 }, ask: { close: 1.1002 } }] }, now), /fresh/);
  assert.throws(() => extractCurrentBidAsk({ candles: [{ time: "2027-01-01T12:00:00.000Z", bid: { close: 1.1 } }] }, now), /fresh/);
  assert.throws(() => extractCurrentBidAsk({ candles: [{ time: "2027-01-01T12:00:00.000Z", bid: { close: 1.1003 }, ask: { close: 1.1002 } }] }, now), /fresh/);
});
