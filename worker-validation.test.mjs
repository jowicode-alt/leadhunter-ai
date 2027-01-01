import { test } from "node:test";
import assert from "node:assert/strict";
import { validateInstrumentVolume } from "./worker.js";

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
