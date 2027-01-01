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
    assert.equal(calls, 4);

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
