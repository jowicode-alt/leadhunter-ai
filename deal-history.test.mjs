import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileClosedPositions } from "./deal-history.mjs";

const event = (id, position, type, time, fields = {}) => ({
  event_time: time,
  deal: { deal_id: String(id), position_id: String(position), type, ...fields }
});

test("reconciles completed position net of open/close commissions and linked swap fees", () => {
  const result = reconcileClosedPositions([
    event(1, 10, "open", "2027-01-01T10:00:00Z", { volume: "0.01", commission: "-0.01", profit: { amount: "0", currency: "USD" } }),
    event(2, 10, "close", "2027-01-01T10:01:00Z", { volume: "0.01", commission: "-0.01", profit: { amount: "0.50", currency: "USD" } }),
    event(3, 10, "swap_fee", "2027-01-01T10:01:01Z", { profit: { amount: "-0.02", currency: "USD" } }),
  ], { accountCurrency: "USD", historyComplete: true });
  assert.equal(result.complete, true);
  assert.equal(result.positions[0].netProfit, "0.46");
  assert.equal(result.positions[0].outcome, "win");
  assert.equal(result.consecutiveLosses, 0);
});

test("does not classify a partially closed position", () => {
  const result = reconcileClosedPositions([
    event(1, 10, "open", "2027-01-01T10:00:00Z", { volume: "0.02" }),
    event(2, 10, "close", "2027-01-01T10:01:00Z", { volume: "0.01", profit: { amount: "-0.20", currency: "USD" } }),
  ], { accountCurrency: "USD", historyComplete: true });
  assert.equal(result.complete, false);
  assert.equal(result.consecutiveLosses, null);
  assert.equal(result.unresolved[0].reason, "partial-close-incomplete");
});

test("deduplicates deal ids and counts newest consecutive losses only", () => {
  const rows = [
    event(1, 10, "open", "2027-01-01T10:00:00Z", { volume: "0.01" }),
    event(2, 10, "close", "2027-01-01T10:01:00Z", { volume: "0.01", profit: { amount: "-1.00", currency: "USD" } }),
    event(3, 11, "open", "2027-01-01T10:02:00Z", { volume: "0.01" }),
    event(4, 11, "close", "2027-01-01T10:03:00Z", { volume: "0.01", profit: { amount: "-0.10", currency: "USD" } }),
    event(5, 12, "open", "2027-01-01T10:04:00Z", { volume: "0.01" }),
    event(6, 12, "close", "2027-01-01T10:05:00Z", { volume: "0.01", profit: { amount: "-0.10", currency: "USD" } }),
    event(7, 13, "open", "2027-01-01T10:06:00Z", { volume: "0.01" }),
    event(8, 13, "close", "2027-01-01T10:07:00Z", { volume: "0.01", profit: { amount: "0.00", currency: "USD" } }),
    event(8, 13, "close", "2027-01-01T10:07:00Z", { volume: "0.01", profit: { amount: "0.00", currency: "USD" } }),
  ];
  const result = reconcileClosedPositions(rows, { accountCurrency: "USD", historyComplete: true });
  assert.equal(result.complete, true);
  assert.equal(result.positions.length, 4);
  assert.equal(result.consecutiveLosses, 0);
  assert.equal(result.lockoutRequired, false);
});

test("requires complete history and rejects mixed-currency results", () => {
  const rows = [
    event(1, 10, "open", "2027-01-01T10:00:00Z", { volume: "0.01" }),
    event(2, 10, "close", "2027-01-01T10:01:00Z", { volume: "0.01", profit: { amount: "-0.20", currency: "EUR" } }),
  ];
  assert.equal(reconcileClosedPositions(rows, { accountCurrency: "USD" }).reason, "history-not-complete");
  const result = reconcileClosedPositions(rows, { accountCurrency: "USD", historyComplete: true });
  assert.equal(result.complete, false);
  assert.equal(result.unresolved[0].reason, "close-profit-volume-or-currency-unresolved");
});

test("signals lockout after three consecutive fully closed losses", () => {
  const rows = [];
  for (let i = 0; i < 3; i++) {
    rows.push(event(i * 2 + 1, i + 1, "open", `2027-01-01T10:0${i * 2}:00Z`, { volume: "0.01" }));
    rows.push(event(i * 2 + 2, i + 1, "close", `2027-01-01T10:0${i * 2 + 1}:00Z`, { volume: "0.01", profit: { amount: "-0.01", currency: "USD" } }));
  }
  const result = reconcileClosedPositions(rows, { accountCurrency: "USD", historyComplete: true });
  assert.equal(result.consecutiveLosses, 3);
  assert.equal(result.lockoutRequired, true);
});
