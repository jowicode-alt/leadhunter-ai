import { test } from "node:test";
import assert from "node:assert/strict";
import { encryptCredentials, decryptCredentials, PrimeBotVault } from "./primebot-vault.js";

const secret = "0123456789abcdef".repeat(4);
const credentials = {
  accountId: "123456",
  apiKey: "exnsk-examplekey123",
  privateKey: "a".repeat(128),
  discoveryHost: "https://api.exness.com"
};

test("encrypts credentials and decrypts only with the same key and user scope", async () => {
  const encrypted = await encryptCredentials(credentials, secret, "user-a");
  assert.notEqual(encrypted.ciphertext, btoa(JSON.stringify(credentials)));
  assert.deepEqual(await decryptCredentials(encrypted, secret, "user-a"), credentials);
  await assert.rejects(() => decryptCredentials(encrypted, secret, "user-b"));
  await assert.rejects(() => decryptCredentials(encrypted, "f".repeat(64), "user-a"));
});

test("rejects malformed encryption secrets", async () => {
  await assert.rejects(() => encryptCredentials(credentials, "not-a-key", "user-a"));
});

test("vault stores ciphertext only and never returns credentials", async () => {
  const values = new Map();
  const ctx = {
    id: { toString: () => "firebase-user-1" },
    storage: {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key),
      getAlarm: async () => values.get("alarm") ?? null,
      setAlarm: async when => values.set("alarm", when),
      deleteAlarm: async () => values.delete("alarm")
    }
  };
  const vault = new PrimeBotVault(ctx, { PRIMEBOT_ENCRYPTION_KEY: secret });
  const put = await vault.fetch(new Request("https://vault.internal/credentials", {
    method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
  }));
  assert.equal(put.status, 200);
  const envelope = values.get("credentials");
  assert.ok(envelope?.ciphertext);
  assert.equal(JSON.stringify(envelope).includes(credentials.privateKey), false);
  const status = await (await vault.fetch(new Request("https://vault.internal/status"))).json();
  assert.equal(status.credentialsStored, true);
  assert.equal(status.accountId, credentials.accountId);
  assert.equal(status.executionEnabled, false);
  assert.equal(status.backgroundState, "stopped");
  const stored = await decryptCredentials(envelope, secret, "firebase-user-1");
  assert.deepEqual(stored, credentials);
});

test("vault refuses live start until the verified engine is implemented", async () => {
  const vault = new PrimeBotVault({ id: { toString: () => "u" }, storage: { get: async () => null, put: async () => {}, delete: async () => {} } }, { PRIMEBOT_ENCRYPTION_KEY: secret });
  const response = await vault.fetch(new Request("https://vault.internal/start", { method: "POST" }));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).started, false);
});


test("read-only monitor cannot start without encrypted credentials", async () => {
  const values = new Map();
  const vault = new PrimeBotVault({
    id: { toString: () => "monitor-user" },
    storage: {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key),
      getAlarm: async () => values.get("alarm") ?? null,
      setAlarm: async when => values.set("alarm", when),
      deleteAlarm: async () => values.delete("alarm")
    }
  }, { PRIMEBOT_ENCRYPTION_KEY: secret });
  const response = await vault.fetch(new Request("https://vault.internal/monitor/start", { method: "POST" }));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).started, false);
  assert.equal(values.get("bot-state"), undefined);
});

test("monitor stop cancels its alarm and never enables execution", async () => {
  const values = new Map([["bot-state", "monitoring"], ["alarm", Date.now() + 60000]]);
  const vault = new PrimeBotVault({
    id: { toString: () => "monitor-user" },
    storage: {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key),
      getAlarm: async () => values.get("alarm") ?? null,
      setAlarm: async when => values.set("alarm", when),
      deleteAlarm: async () => values.delete("alarm")
    }
  }, { PRIMEBOT_ENCRYPTION_KEY: secret });
  const response = await vault.fetch(new Request("https://vault.internal/monitor/stop", { method: "POST" }));
  const result = await response.json();
  assert.equal(result.stopped, true);
  assert.equal(result.executionEnabled, false);
  assert.equal(values.get("bot-state"), "stopped");
  assert.equal(values.has("alarm"), false);
});


test("background monitor snapshots Exness state and reschedules without placing orders", async () => {
  const values = new Map();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async url => {
    calls += 1;
    if (String(url).includes("/access-point")) {
      return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    }
    return Response.json({
      account_state: { balance: "50.00", equity: "51.00", used_margin: "2.00" },
      positions: [{
        position_id: "9001", instrument: "EURUSD", direction: "buy",
        volume: "0.01", open_price: "1.10000", stop_loss_price: "1.09000"
      }]
    });
  };
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "monitor-user" }, storage }, { PRIMEBOT_ENCRYPTION_KEY: secret });
    const saved = await vault.fetch(new Request("https://vault.internal/credentials", {
      method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
    }));
    assert.equal(saved.status, 200);

    const started = await vault.fetch(new Request("https://vault.internal/monitor/start", { method: "POST" }));
    const startResult = await started.json();
    assert.equal(startResult.started, true);
    assert.equal(startResult.executionEnabled, false);
    assert.equal(startResult.snapshot.openPositions[0].positionId, "9001");
    assert.ok(values.get("alarm"));

    await vault.alarm();
    const snapshot = values.get("monitor-snapshot");
    assert.equal(snapshot.accountState.equity, "51.00");
    assert.equal(snapshot.openPositions.length, 1);
    assert.ok(values.get("alarm") > Date.now());
    assert.equal(calls, 3, "cached Exness access point should avoid a repeated discovery request");

    const status = await (await vault.fetch(new Request("https://vault.internal/status"))).json();
    assert.equal(status.monitorActive, true);
    assert.equal(status.executionEnabled, false);
    assert.equal(JSON.stringify(status).includes(credentials.privateKey), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("normalizes Exness snapshot positions with P/L costs and protective prices", async () => {
  const values = new Map();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes("/access-point")) {
      return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    }
    return Response.json({
      account_state: { balance: "50.00", equity: "50.12", used_margin: "2.00" },
      positions: [{
        position_id: 12345, instrument: "EURUSD", direction: "buy",
        volume: "0.01", open_price: "1.10020", current_price: "1.10120",
        profit: "0.10", commission: "-0.01", swap: "0.00",
        stop_loss_price: "1.09920", take_profit_price: "1.10120", state: "open"
      }]
    });
  };
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "snapshot-user" }, storage }, { PRIMEBOT_ENCRYPTION_KEY: secret });
    const saved = await vault.fetch(new Request("https://vault.internal/credentials", {
      method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
    }));
    assert.equal(saved.status, 200);
    const snapshot = await vault.readAccountSnapshot(credentials);
    assert.deepEqual(snapshot.accountState, { balance: "50.00", equity: "50.12", usedMargin: "2.00" });
    assert.equal(snapshot.openPositions[0].positionId, "12345");
    assert.equal(snapshot.openPositions[0].profit, "0.10");
    assert.equal(snapshot.openPositions[0].commission, "-0.01");
    assert.equal(snapshot.openPositions[0].swap, "0.00");
    assert.equal(snapshot.openPositions[0].currentPrice, "1.10120");
    assert.equal(snapshot.openPositions[0].stopLossPrice, "1.09920");
    assert.equal(snapshot.openPositions[0].takeProfitPrice, "1.10120");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("background vault retrieves paginated Exness deal history without exposing credentials", async () => {
  const values = new Map();
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url);
    requested.push(path);
    if (path.includes("/v1/trading/access-point")) {
      return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    }
    if (path.includes("/v1/history/accounts/123456/deals?")) {
      return Response.json({
        items: [
          { event_time: "2027-01-01T10:00:00Z", deal: {
            deal_id: "7001", position_id: "9001", type: "close",
            profit: { amount: "-0.25", currency: "USD" }, commission: "-0.01"
          } }
        ],
        next_cursor: "cursor-next-123",
        has_more: true
      });
    }
    throw new Error("Unexpected mocked Exness request: " + path);
  };
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "history-user" }, storage }, { PRIMEBOT_ENCRYPTION_KEY: secret });
    const saved = await vault.fetch(new Request("https://vault.internal/credentials", {
      method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
    }));
    assert.equal(saved.status, 200);

    const response = await vault.fetch(new Request("https://vault.internal/history/deals", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00Z", limit: 50 })
    }));
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.items[0].deal.position_id, "9001");
    assert.equal(result.nextCursor, "cursor-next-123");
    assert.equal(result.hasMore, true);
    assert.ok(requested.some(path => path.includes("from=2027-01-01T00%3A00%3A00Z")));
    assert.ok(requested.some(path => path.includes("limit=50")));
    assert.equal(JSON.stringify(result).includes(credentials.privateKey), false);

    const next = await vault.fetch(new Request("https://vault.internal/history/deals", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cursor: "cursor-next-123", limit: 50 })
    }));
    assert.equal(next.status, 200);
    assert.ok(requested.some(path => path.includes("cursor=cursor-next-123")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("deal history rejects malformed ranges before contacting Exness", async () => {
  const values = new Map();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("Should not call Exness."); };
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "history-invalid-user" }, storage }, { PRIMEBOT_ENCRYPTION_KEY: secret });
    await vault.fetch(new Request("https://vault.internal/credentials", {
      method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
    }));
    const response = await vault.fetch(new Request("https://vault.internal/history/deals", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "not-a-date", to: "2027-01-02T00:00:00Z", limit: 500 })
    }));
    assert.equal(response.status, 400);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("persistent loss lockout denies entries and requires explicit reset confirmation", async () => {
  const values = new Map([
    ["entry-lock", true],
    ["entry-lock-reason", "Three consecutive fully closed losing positions"],
    ["loss-streak", 3]
  ]);
  const vault = new PrimeBotVault({
    id: { toString: () => "loss-lock-user" },
    storage: {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key),
      deleteAlarm: async () => {}
    }
  }, { PRIMEBOT_ENCRYPTION_KEY: secret });

  const permission = await (await vault.fetch(new Request("https://vault.internal/entry-permission"))).json();
  assert.equal(permission.allowed, false);
  assert.equal(permission.lossStreak, 3);

  const denied = await vault.fetch(new Request("https://vault.internal/loss-streak/reset", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmReset: false })
  }));
  assert.equal(denied.status, 403);
  assert.equal(values.get("entry-lock"), true);

  const reset = await vault.fetch(new Request("https://vault.internal/loss-streak/reset", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmReset: true })
  }));
  assert.equal(reset.status, 200);
  assert.equal(values.get("entry-lock"), false);
  assert.equal(values.get("loss-streak"), 0);
  const allowed = await (await vault.fetch(new Request("https://vault.internal/entry-permission"))).json();
  assert.equal(allowed.allowed, true);
});


test("live start requires explicit confirmation and an approved instrument", async () => {
  const values = new Map();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes("/access-point")) return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    if (String(url).includes("/snapshot")) return Response.json({ account_state: { balance: "50", equity: "50" }, positions: [] });
    if (String(url).includes("/configuration/accounts/123456/account")) return Response.json({ settings: { currency: "USD" }, trade_mode: "full", account_status: "active" });
    if (String(url).includes("/instruments/EURUSD/conditions")) return Response.json({
      trade_mode: "full", order_types: ["market"], volume_min: "0.01", volume_max: "100", volume_step: "0.01",
      contract_size: "100000", point_digits: 5, base_currency: "EUR", quote_currency: "USD", calc_mode: "forex"
    });
    throw new Error("Unexpected mocked Exness request: " + String(url));
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "live-start-user" }, storage }, { PRIMEBOT_ENCRYPTION_KEY: secret });
    await vault.fetch(new Request("https://vault.internal/credentials", {
      method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
    }));
    const denied = await vault.fetch(new Request("https://vault.internal/start", {
      method: "POST", body: JSON.stringify({ instrument: "EURUSD" }), headers: { "content-type": "application/json" }
    }));
    assert.equal(denied.status, 403);
    const invalid = await vault.fetch(new Request("https://vault.internal/start", {
      method: "POST", body: JSON.stringify({ instrument: "UNKNOWN", confirmLiveTrading: true }), headers: { "content-type": "application/json" }
    }));
    assert.equal(invalid.status, 400);
    const started = await vault.fetch(new Request("https://vault.internal/start", {
      method: "POST", body: JSON.stringify({ instrument: "EURUSD", confirmLiveTrading: true }), headers: { "content-type": "application/json" }
    }));
    const result = await started.json();
    assert.equal(result.started, true);
    assert.equal(result.executionEnabled, true);
    assert.equal(result.instrument, "EURUSD");
    assert.equal(values.get("bot-state"), "trading");
    assert.ok(values.get("alarm"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("background execution opens five FX positions only after Exness confirms each protected order", async () => {
  const values = new Map();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  const originalFetch = globalThis.fetch;
  const positions = [];
  const submitted = [];
  let operationId = 0;
  const now = Date.now();
  const candles = Array.from({ length: 100 }, (_, i) => {
    const close = 1.1 + i * 0.00002 + 0.001 * Math.sin(i / 3);
    return {
      time: new Date(now - (100 - i) * 300000).toISOString(),
      bid: { open: close, high: close + 0.0001, low: close - 0.0001, close }
    };
  });
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    if (url.includes("/access-point")) return Response.json({ account_id: "123456", access_point: "https://ap-1.exness.com" });
    if (url.includes("/configuration/accounts/123456/account")) return Response.json({ settings: { currency: "USD" }, trade_mode: "full", account_status: "active" });
    if (url.includes("/instruments/EURUSD/conditions")) return Response.json({
      trade_mode: "full", order_types: ["market"], volume_min: "0.01", volume_max: "100", volume_step: "0.01",
      contract_size: "100000", point_digits: 5, base_currency: "EUR", quote_currency: "USD", calc_mode: "forex"
    });
    if (url.includes("/snapshot")) return Response.json({ account_state: { balance: "50", equity: "50", used_margin: "0" }, positions: [...positions] });
    if (url.includes("/candles") && url.includes("price_type=both")) return Response.json({
      candles: [{ time: new Date(Date.now()).toISOString(), bid: { close: 1.1 }, ask: { close: 1.1002 } }]
    });
    if (url.includes("/candles")) return Response.json({ candles });
    if (url.endsWith("/positions") && method === "POST") {
      const body = JSON.parse(init.body);
      submitted.push(body);
      const id = String(9000 + ++operationId);
      positions.push({
        position_id: id, instrument: body.instrument, direction: body.side, volume: body.volume,
        open_price: body.side === "buy" ? "1.1002" : "1.1000",
        stop_loss_price: body.stop_loss_price, take_profit_price: body.take_profit_price,
        profit: "0", commission: "0", swap: "0"
      });
      return Response.json({ operation_id: String(operationId), client_request_id: "primebot-test-" + operationId, status: "accepted" });
    }
    if (url.includes("/operations/")) return Response.json({ status: "confirmed" });
    throw new Error("Unexpected mocked Exness request: " + method + " " + url);
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "live-engine-user" }, storage }, { PRIMEBOT_ENCRYPTION_KEY: secret });
    await vault.fetch(new Request("https://vault.internal/credentials", {
      method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
    }));
    const started = await vault.fetch(new Request("https://vault.internal/start", {
      method: "POST", body: JSON.stringify({ instrument: "EURUSD", confirmLiveTrading: true }), headers: { "content-type": "application/json" }
    }));
    assert.equal(started.status, 200);
    await vault.alarm();
    assert.equal(submitted.length, 5);
    assert.ok(submitted.every(order => order.volume === "0.01" && order.stop_loss_price && order.take_profit_price));
    assert.equal((await vault.fetch(new Request("https://vault.internal/status"))).status, 200);
    const status = await (await vault.fetch(new Request("https://vault.internal/status"))).json();
    assert.equal(status.executionEnabled, true);
    assert.equal(status.managedPositionIds.length, 5);
    assert.equal(status.pendingOperation, false);
    assert.equal(values.get("bot-state"), "trading");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("three confirmed losing bot positions trigger the persistent entry lockout", async () => {
  const values = new Map([
    ["bot-state", "trading"],
    ["engine-instrument", "EURUSD"],
    ["engine-position-ids", ["9001", "9002", "9003"]],
    ["engine-started-at", new Date(Date.now() - 120000).toISOString()],
    ["exness-access-host", "https://ap-1.exness.com"]
  ]);
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  const originalFetch = globalThis.fetch;
  const now = Date.now();
  const candles = Array.from({ length: 100 }, (_, i) => {
    const close = 1.1 + i * 0.00002 + 0.001 * Math.sin(i / 3);
    return { time: new Date(now - (100 - i) * 300000).toISOString(),
      bid: { open: close, high: close + 0.0001, low: close - 0.0001, close } };
  });
  const deals = [];
  for (let i = 1; i <= 3; i++) {
    const opened = new Date(now - 90000 + i * 1000).toISOString();
    const closed = new Date(now - 60000 + i * 1000).toISOString();
    deals.push({ event_time: opened, deal: { deal_id: "o" + i, position_id: String(9000 + i), type: "open", volume: "0.01", commission: "0", currency: "USD" } });
    deals.push({ event_time: closed, deal: { deal_id: "c" + i, position_id: String(9000 + i), type: "close", volume: "0.01", profit: "-1.00", commission: "0", currency: "USD" } });
  }
  const submitted = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("/configuration/accounts/123456/account")) return Response.json({ settings: { currency: "USD" }, trade_mode: "full", account_status: "active" });
    if (url.includes("/snapshot")) return Response.json({ account_state: { balance: "50", equity: "50" }, positions: [] });
    if (url.includes("/history/accounts/123456/deals")) return Response.json({ items: deals, has_more: false });
    if (url.includes("/instruments/EURUSD/conditions")) return Response.json({
      trade_mode: "full", order_types: ["market"], volume_min: "0.01", volume_max: "100", volume_step: "0.01",
      contract_size: "100000", point_digits: 5, base_currency: "EUR", quote_currency: "USD", calc_mode: "forex"
    });
    if (url.includes("/candles") && url.includes("price_type=both")) return Response.json({
      candles: [{ time: new Date(Date.now()).toISOString(), bid: { close: 1.1 }, ask: { close: 1.1002 } }]
    });
    if (url.includes("/candles")) return Response.json({ candles });
    if (url.endsWith("/positions") && init.method === "POST") { submitted.push(JSON.parse(init.body)); return Response.json({ operation_id: "99", status: "accepted" }); }
    throw new Error("Unexpected mocked Exness request: " + url);
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "loss-lock-user" }, storage }, { PRIMEBOT_ENCRYPTION_KEY: secret });
    await vault.fetch(new Request("https://vault.internal/credentials", {
      method: "PUT", body: JSON.stringify(credentials), headers: { "content-type": "application/json" }
    }));
    // Restore the execution state after credential setup clears previous bot state.
    for (const [key, value] of [
      ["bot-state", "trading"], ["engine-instrument", "EURUSD"],
      ["engine-position-ids", ["9001", "9002", "9003"]],
      ["engine-started-at", new Date(Date.now() - 120000).toISOString()],
      ["exness-access-host", "https://ap-1.exness.com"]
    ]) await storage.put(key, value);
    await vault.alarm();
    assert.equal(values.get("loss-streak"), 3);
    assert.equal(values.get("entry-lock"), true);
    assert.equal((await storage.get("engine-position-ids")).length, 0);
    assert.equal(submitted.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("trailing-stop workflow updates only a managed position and exposes broker-confirmed status", async () => {
  const values = new Map([
    ["exness-access-host", "https://ap-1.exness.com"],
    ["engine-instrument", "EURUSD"],
    ["engine-position-ids", ["9001", "9002", "9003", "9004", "9005"]],
    ["engine-started-at", new Date(Date.now() - 60000).toISOString()]
  ]);
  const positions = Array.from({ length: 5 }, (_, i) => ({
    position_id: String(9001 + i), instrument: "EURUSD", direction: "buy", volume: "0.01",
    open_price: "1.10020", current_price: "1.10150", profit: "1.30",
    stop_loss_price: "1.09920", take_profit_price: "1.10120", state: "open"
  }));
  const orders = positions.map((p, i) => ({
    order_id: String(8001 + i), position_id: p.position_id, order_type: "sltp",
    state: "placed", stop_loss_price: "1.09920", take_profit_price: "1.10120"
  }));
  const now = Date.now();
  const candles = Array.from({ length: 100 }, (_, i) => {
    const close = 1.1 + i * 0.00002 + 0.001 * Math.sin(i / 3);
    return { time: new Date(now - (100 - i) * 300000).toISOString(),
      bid: { open: close, high: close + 0.0001, low: close - 0.0001, close } };
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input), method = init.method || "GET";
    if (url.includes("/configuration/accounts/123456/account")) {
      return Response.json({ settings: { currency: "USD" }, trade_mode: "full", account_status: "active" });
    }
    if (url.includes("/instruments/EURUSD/conditions")) {
      return Response.json({ trade_mode: "full", order_types: ["market"], volume_min: "0.01",
        volume_max: "100", volume_step: "0.01", contract_size: "100000", point_digits: 5,
        base_currency: "EUR", quote_currency: "USD", calc_mode: "forex" });
    }
    if (url.includes("/snapshot")) return Response.json({
      account_state: { balance: "50", equity: "56.5" }, positions: [...positions], orders: [...orders]
    });
    if (url.includes("/candles") && url.includes("price_type=both")) {
      return Response.json({ candles: [{ time: new Date().toISOString(),
        bid: { close: 1.10150 }, ask: { close: 1.10170 } }] });
    }
    if (url.includes("/candles")) return Response.json({ candles });
    if (method === "PATCH" && url.endsWith("/orders/8001")) {
      const body = JSON.parse(init.body);
      orders[0].stop_loss_price = body.stop_loss_price;
      return Response.json({ operation_id: "777", status: "accepted" });
    }
    if (url.endsWith("/operations/777")) return Response.json({ status: "confirmed" });
    throw new Error("Unexpected mocked Exness request: " + method + " " + url);
  };
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    getAlarm: async () => values.get("alarm") ?? null,
    setAlarm: async when => values.set("alarm", when),
    deleteAlarm: async () => values.delete("alarm")
  };
  try {
    const vault = new PrimeBotVault({ id: { toString: () => "trailing-integration-user" }, storage }, {});
    await vault.runLiveExecutionCycle(credentials);
    const states = await storage.get("engine-trailing-status");
    assert.ok(Array.isArray(Object.values(states)));
    assert.equal(states["9001"].status, "active-confirmed");
    assert.equal(states["9001"].stopLossPrice, orders[0].stop_loss_price);
    const status = await (await vault.fetch(new Request("https://vault.internal/status"))).json();
    assert.equal(status.trailingStops[0].status, "active-confirmed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
