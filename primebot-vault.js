const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeHex(value) {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("PRIMEBOT_ENCRYPTION_KEY must be a 64-character hexadecimal key.");
  }
  return Uint8Array.from(value.match(/.{2}/g), byte => parseInt(byte, 16));
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

async function encryptionKey(secret) {
  return crypto.subtle.importKey("raw", decodeHex(secret), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptCredentials(credentials, secret, associatedData) {
  const key = await encryptionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(credentials));
  const ciphertext = await crypto.subtle.encrypt({
    name: "AES-GCM",
    iv,
    additionalData: encoder.encode(associatedData)
  }, key, plaintext);
  return { version: 1, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) };
}

export async function decryptCredentials(envelope, secret, associatedData) {
  if (!envelope || envelope.version !== 1 || typeof envelope.iv !== "string" || typeof envelope.ciphertext !== "string") {
    throw new Error("Stored PrimeBot credentials have an unsupported encrypted format.");
  }
  const key = await encryptionKey(secret);
  const plaintext = await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: fromBase64(envelope.iv),
    additionalData: encoder.encode(associatedData)
  }, key, fromBase64(envelope.ciphertext));
  return JSON.parse(decoder.decode(plaintext));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

export class PrimeBotVault {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const aad = this.ctx.id.toString();
    if (request.method === "GET" && url.pathname === "/status") {
      const envelope = await this.ctx.storage.get("credentials");
      const state = await this.ctx.storage.get("bot-state") || "stopped";
      return json({
        credentialsStored: Boolean(envelope),
        backgroundState: state,
        executionEnabled: false,
        engine: "safety-gated-not-enabled"
      });
    }
    if (request.method === "PUT" && url.pathname === "/credentials") {
      let credentials;
      try { credentials = await request.json(); }
      catch { return json({ error: "Invalid credential payload." }, 400); }
      const accountId = String(credentials.accountId || "").trim();
      const apiKey = String(credentials.apiKey || "").trim();
      const privateKey = String(credentials.privateKey || "").trim();
      const discoveryHost = String(credentials.discoveryHost || "").trim();
      if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) ||
          !privateKey || privateKey.length > 4096 ||
          !( /^[0-9a-fA-F]{128}$/.test(privateKey) || privateKey.startsWith("-----BEGIN PRIVATE KEY-----") ) ||
          discoveryHost.length > 255) {
        return json({ error: "Invalid Exness credentials; nothing was stored." }, 400);
      }
      if (!this.env.PRIMEBOT_ENCRYPTION_KEY) return json({ error: "Secure background storage is not configured." }, 503);
      try {
        const envelope = await encryptCredentials({ accountId, apiKey, privateKey, discoveryHost }, this.env.PRIMEBOT_ENCRYPTION_KEY, aad);
        await this.ctx.storage.put("credentials", envelope);
        await this.ctx.storage.put("bot-state", "stopped");
        return json({ stored: true, encrypted: true, executionEnabled: false });
      } catch {
        return json({ error: "Could not encrypt and store the Exness credentials." }, 503);
      }
    }
    if (request.method === "DELETE" && url.pathname === "/credentials") {
      await this.ctx.storage.delete("credentials");
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ deleted: true, backgroundState: "stopped" });
    }
    if (request.method === "POST" && url.pathname === "/start") {
      return json({
        started: false,
        executionEnabled: false,
        error: "The live background trading engine is not enabled. No orders were submitted."
      }, 409);
    }
    if (request.method === "POST" && url.pathname === "/stop") {
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ stopped: true, executionEnabled: false, message: "Background trading is stopped; no new orders can be started." });
    }
    return json({ error: "Background service endpoint not found." }, 404);
  }
}
