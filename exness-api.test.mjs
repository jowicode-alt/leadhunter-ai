import { test } from "node:test";
import assert from "node:assert/strict";
import { b64url, importExnessPrivateKey, signExnessRequest, trustedExnessHost } from "./exness-api.js";

test("imports Exness 128-character Ed25519 private key and matches RFC 8032 vector", async () => {
  const keyHex = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  const key = await importExnessPrivateKey(keyHex);
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", key, new Uint8Array()));
  assert.equal(
    Array.from(signature, b => b.toString(16).padStart(2, "0")).join(""),
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
    "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
  );
  assert.equal(b64url(signature).includes("="), false);
});

test("accepts only trusted HTTPS Exness hosts", () => {
  assert.equal(trustedExnessHost("https://api.exness.com"), "https://api.exness.com");
  assert.equal(trustedExnessHost("https://ap-example.exness.com/"), "https://ap-example.exness.com");
  assert.throws(() => trustedExnessHost("http://api.exness.com"));
  assert.throws(() => trustedExnessHost("https://exness.com.attacker.example"));
  assert.throws(() => trustedExnessHost("https://user:pass@api.exness.com"));
  assert.throws(() => trustedExnessHost("https://api.exness.com/path"));
});

test("signs Exness POST requests with matching idempotency and JSON body hash", async () => {
  const keyHex = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  const key = await importExnessPrivateKey(keyHex);
  const body = {instrument:"EURUSD",side:"buy",volume:"0.01"};
  const headers = await signExnessRequest("POST","/v1/trading/accounts/123/positions","exnsk-testkey",key,body,"primebot-test-12345");
  const raw = atob(headers["EXN-DATA"].replace(/-/g,"+").replace(/_/g,"/"));
  const payload = JSON.parse(raw);
  assert.equal(payload.method,"POST");
  assert.equal(payload.idempotency_key,headers["EXN-IDEMPOTENCY-KEY"]);
  assert.equal(payload.path,"/v1/trading/accounts/123/positions");
  assert.equal(payload.body_hash,b64url(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(body)))));
  assert.equal(headers["EXN-SIGN-VERSION"],"1");
  await assert.rejects(()=>signExnessRequest("POST","/x","exnsk-testkey",key,body,"bad"));
});
