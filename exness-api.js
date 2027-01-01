const encoder = new TextEncoder();

export function b64url(bytes) {
  // Web Crypto digest() returns an ArrayBuffer, which is not directly iterable.
  // Normalize buffers and typed-array views before encoding.
  const view = bytes instanceof ArrayBuffer
    ? new Uint8Array(bytes)
    : ArrayBuffer.isView(bytes)
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : bytes;
  if (!view || typeof view[Symbol.iterator] !== "function") {
    throw new TypeError("Expected binary data for Base64URL encoding.");
  }
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function privateKeyDer(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith("-----BEGIN PRIVATE KEY-----")) {
    const body = trimmed.replace(/-----BEGIN PRIVATE KEY-----/g, "").replace(/-----END PRIVATE KEY-----/g, "").replace(/\s/g, "");
    return decodeBase64Url(body.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  if (!/^[0-9a-fA-F]{128}$/.test(trimmed)) throw new Error("The Exness private key must be the 128-character hex key or an unencrypted PKCS#8 PEM.");
  const seed = new Uint8Array(32);
  for (let i = 0; i < 32; i++) seed[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
  // PKCS#8 wrapper for an Ed25519 32-byte seed.
  const prefix = Uint8Array.from([0x30,0x2e,0x02,0x01,0x00,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x04,0x22,0x04,0x20]);
  const der = new Uint8Array(prefix.length + seed.length);
  der.set(prefix);
  der.set(seed, prefix.length);
  return der;
}

export async function importExnessPrivateKey(value) {
  return crypto.subtle.importKey("pkcs8", privateKeyDer(value), { name: "Ed25519" }, false, ["sign"]);
}

export async function signExnessRequest(method, path, apiKey, privateKey, body = null, idempotencyKey = "") {
  const verb = String(method).toUpperCase();
  if (!["POST", "PATCH", "DELETE"].includes(verb)) throw new Error("Unsupported signed Exness request method.");
  if (!/^[A-Za-z0-9._~-]{5,128}$/.test(idempotencyKey)) throw new Error("A valid Exness idempotency key is required.");
  const bodyText = body === null ? "" : JSON.stringify(body);
  const bodyBytes = encoder.encode(bodyText);
  const bodyHash = b64url(await crypto.subtle.digest("SHA-256", bodyBytes));
  const timestamp = Date.now();
  const payload = {
    api_key: apiKey,
    idempotency_key: idempotencyKey,
    timestamp,
    sign_version: 1,
    method: verb,
    path,
    body_hash: bodyHash
  };
  const raw = encoder.encode(JSON.stringify(payload));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, raw));
  return {
    "User-Agent": "JowiPrimeBot/1.0",
    "Content-Type": "application/json",
    "EXN-API-KEY": apiKey,
    "EXN-IDEMPOTENCY-KEY": idempotencyKey,
    "EXN-TIMESTAMP": String(timestamp),
    "EXN-SIGN-VERSION": "1",
    "EXN-DATA": b64url(raw),
    "EXN-SIGN": b64url(signature)
  };
}

export async function signExnessGet(path, apiKey, privateKey) {
  const timestamp = Date.now();
  const bodyHash = b64url(await crypto.subtle.digest("SHA-256", new Uint8Array()));
  const payload = {
    api_key: apiKey,
    idempotency_key: "",
    timestamp,
    sign_version: 1,
    method: "GET",
    path,
    body_hash: bodyHash
  };
  const raw = encoder.encode(JSON.stringify(payload));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, raw));
  return {
    "User-Agent": "JowiPrimeBot/1.0",
    "EXN-API-KEY": apiKey,
    "EXN-IDEMPOTENCY-KEY": "",
    "EXN-TIMESTAMP": String(timestamp),
    "EXN-SIGN-VERSION": "1",
    "EXN-DATA": b64url(raw),
    "EXN-SIGN": b64url(signature)
  };
}

export function trustedExnessHost(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("Enter the HTTPS host shown in Exness API Management."); }
  const host = parsed.hostname.toLowerCase();
  const trusted = host === "exness.com" || host.endsWith(".exness.com") || host === "exness-api.com" || host.endsWith(".exness-api.com");
  if (parsed.protocol !== "https:" || !trusted || parsed.username || parsed.password || (parsed.port && parsed.port !== "443") || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("The Exness API host must be a trusted HTTPS Exness hostname with no path or query.");
  }
  return "https://" + host;
}
