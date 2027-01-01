import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { validateInstrumentVolume, extractCurrentBidAsk } from "./worker.js";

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


test("live market entry sends the calculated cash-risk stop with the Exness order", async () => {
  const originalFetch = globalThis.fetch;
  let submittedBody = null;
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.includes("identitytoolkit.googleapis.com")) {
      return Response.json({ users: [{ localId: "test-user" }] });
    }
    if (url.includes("/v1/trading/access-point")) {
      return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    }
    if (url.includes("/v1/configuration/accounts/123456/account")) {
      return Response.json({ settings: { currency: "USD" }, trade_mode: "full_access", account_status: "active" });
    }
    if (url.includes("/instruments/EURUSD/conditions")) {
      return Response.json({
        trade_mode: "enabled", order_types: ["market"], volume_min: "0.01",
        volume_max: "100", volume_step: "0.01", contract_size: "100000",
        point_digits: 5, base_currency: "EUR", quote_currency: "USD", calc_mode: "forex"
      });
    }
    if (url.includes("/v1/market-data/accounts/123456/candles?")) {
      return Response.json({
        candles: [{
          time: new Date(Date.now() - 30000).toISOString(),
          bid: { close: 1.1000 }, ask: { close: 1.1002 }
        }]
      });
    }
    if (url.endsWith("/v1/trading/accounts/123456/positions") && options.method === "POST") {
      submittedBody = JSON.parse(options.body);
      return Response.json({ operation_id: "1234567", client_request_id: "request-123" });
    }
    throw new Error("Unexpected mocked Exness request: " + url);
  };

  try {
    const response = await worker.fetch(new Request("https://worker.test/api/exness/trade/open", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        accountId: "123456", apiKey: "exnsk-examplekey123",
        privateKey: "a".repeat(128), discoveryHost: "https://api.exness.com",
        instrument: "EURUSD", side: "buy", volume: "0.01", confirmLiveTrading: true
      })
    }), {
      FIREBASE_WEB_API_KEY: "test-key",
      PRIMEBOT_VAULT: { idFromName: id => id, get: () => ({ fetch: async () => Response.json({ allowed: true, locked: false }) }) }
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.stopLossPrice, "1.09920");
    assert.equal(result.configuredMaxLossUsd, 1);
    assert.equal(result.takeProfitPrice, "1.10030");
    assert.equal(result.configuredProfitTargetUsd, 0.10);
    assert.equal(submittedBody.stop_loss_price, "1.09920");
    assert.equal(submittedBody.take_profit_price, "1.10030");
    assert.equal(submittedBody.volume, "0.01");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("close request is reported closed only after confirmed operation and fresh snapshot", async () => {
  const originalFetch = globalThis.fetch;
  let closeRequests = 0;
  let snapshots = 0;
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.includes("identitytoolkit.googleapis.com")) {
      return Response.json({ users: [{ localId: "test-user" }] });
    }
    if (url.includes("/v1/trading/access-point")) {
      return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    }
    if (url.endsWith("/v1/trading/accounts/123456/snapshot")) {
      snapshots += 1;
      return Response.json({ positions: snapshots === 1 ? [{ position_id: "9001" }] : [] });
    }
    if (url.endsWith("/v1/trading/accounts/123456/positions/9001") && options.method === "DELETE") {
      closeRequests += 1;
      assert.equal(options.headers["EXN-IDEMPOTENCY-KEY"], "close-test-9001");
      return Response.json({ operation_id: "1234567", client_request_id: "close-test-9001", status: "accepted" });
    }
    if (url.endsWith("/v1/trading/accounts/123456/operations/1234567")) {
      return Response.json({ operation_id: "1234567", status: "confirmed" });
    }
    throw new Error("Unexpected mocked Exness request: " + url);
  };

  try {
    const response = await worker.fetch(new Request("https://worker.test/api/exness/trade/close", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        accountId: "123456", apiKey: "exnsk-examplekey123",
        privateKey: "a".repeat(128), discoveryHost: "https://api.exness.com",
        positionId: "9001", idempotencyKey: "close-test-9001", confirmLiveTrading: true
      })
    }), { FIREBASE_WEB_API_KEY: "test-key" });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.closeRequested, true);
    assert.equal(result.brokerConfirmedClosed, true);
    assert.equal(result.status, "confirmed");
    assert.equal(closeRequests, 1);
    assert.equal(snapshots, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pending Exness close operation is never reported as closed", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes("identitytoolkit.googleapis.com")) return Response.json({ users: [{ localId: "test-user" }] });
    if (url.includes("/v1/trading/access-point")) return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    if (url.endsWith("/v1/trading/accounts/123456/snapshot")) return Response.json({ positions: [{ position_id: "9001" }] });
    if (url.endsWith("/v1/trading/accounts/123456/positions/9001")) return Response.json({ operation_id: "1234567" });
    if (url.endsWith("/v1/trading/accounts/123456/operations/1234567")) return Response.json({ status: "pending" });
    throw new Error("Unexpected mocked Exness request: " + url);
  };
  try {
    const response = await worker.fetch(new Request("https://worker.test/api/exness/trade/close", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        accountId: "123456", apiKey: "exnsk-examplekey123",
        privateKey: "a".repeat(128), discoveryHost: "https://api.exness.com",
        positionId: "9001", idempotencyKey: "close-test-pending", confirmLiveTrading: true
      })
    }), { FIREBASE_WEB_API_KEY: "test-key" });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.closeRequested, true);
    assert.equal(result.brokerConfirmedClosed, false);
    assert.equal(result.status, "pending");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("worker blocks new live entries when persistent loss lockout is active", async () => {
  const originalFetch = globalThis.fetch;
  let brokerCalls = 0;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes("identitytoolkit.googleapis.com")) return Response.json({ users: [{ localId: "test-user" }] });
    brokerCalls++;
    throw new Error("Broker must not be contacted while locked.");
  };
  try {
    const response = await worker.fetch(new Request("https://worker.test/api/exness/trade/open", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        accountId: "123456", apiKey: "exnsk-examplekey123",
        privateKey: "a".repeat(128), discoveryHost: "https://api.exness.com",
        instrument: "EURUSD", side: "buy", volume: "0.01", confirmLiveTrading: true
      })
    }), {
      FIREBASE_WEB_API_KEY: "test-key",
      PRIMEBOT_VAULT: { idFromName: id => id, get: () => ({ fetch: async () => Response.json({
        allowed: false, locked: true, lossStreak: 3, reason: "Three consecutive losses"
      }) }) }
    });
    const result = await response.json();
    assert.equal(response.status, 423);
    assert.match(result.error, /locked/);
    assert.equal(brokerCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
