"""Read-only Exness account connection. No trading methods."""
import os, time, json, base64, hashlib
from urllib.parse import urlsplit, urlencode
import requests
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

def b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")

def require(name):
    value = os.environ.get(name)
    if not value:
        raise ValueError("Missing environment variable: " + name)
    return value

def trusted_host(value):
    p = urlsplit(value)
    if (p.scheme != "https" or not p.hostname or p.username or p.password
        or p.port not in (None, 443) or p.path not in ("", "/")
        or p.query or p.fragment or not (p.hostname == "exness.com"
        or p.hostname.endswith(".exness.com") or p.hostname == "exness-api.com"
        or p.hostname.endswith(".exness-api.com"))):
        raise ValueError("Untrusted Exness host")
    return "https://" + p.hostname

def load_key(value):
    if value.startswith("-----BEGIN"):
        key = serialization.load_pem_private_key(value.replace("\\n", "\n").encode(), password=None)
        if not isinstance(key, Ed25519PrivateKey):
            raise ValueError("Expected Ed25519 private key")
        return key
    raw = bytes.fromhex(value)
    if len(raw) != 64:
        raise ValueError("Expected Exness 128-character hex key")
    key = Ed25519PrivateKey.from_private_bytes(raw[:32])
    public = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    if public != raw[32:]:
        raise ValueError("Invalid Ed25519 key pair")
    return key

def signed_headers(path, key_id, key):
    ts = int(time.time() * 1000)
    payload = {"api_key": key_id, "idempotency_key": "", "timestamp": ts,
               "sign_version": 1, "method": "GET", "path": path,
               "body_hash": b64(hashlib.sha256(b"").digest())}
    raw = json.dumps(payload, separators=(",", ":")).encode()
    return {"User-Agent": "JowiPrimeBot/0.2", "EXN-API-KEY": key_id,
            "EXN-IDEMPOTENCY-KEY": "", "EXN-TIMESTAMP": str(ts),
            "EXN-SIGN-VERSION": "1", "EXN-DATA": b64(raw),
            "EXN-SIGN": b64(key.sign(raw))}

def read(base, path, key_id, key):
    response = requests.get(trusted_host(base) + path,
        headers=signed_headers(path, key_id, key), timeout=15, allow_redirects=False)
    if response.status_code != 200:
        raise RuntimeError("Exness HTTP %s; check account scope, gateway and IP restrictions." % response.status_code)
    return response.json()

def connect():
    account = require("EXN_ACCOUNT_ID")
    if not account.isdecimal() or len(account) > 20:
        raise ValueError("Invalid account ID")
    key_id = require("EXN_API_KEY")
    key = load_key(require("EXN_PRIVATE_KEY"))
    gateway = require("EXN_DISCOVERY_BASE_URL")
    discovery = read(gateway, "/v1/trading/access-point?" + urlencode({"account_id": account}), key_id, key)
    if discovery.get("account_id") != account:
        raise RuntimeError("Discovery returned unexpected account")
    access = discovery["access_point"]
    return read(access, "/v1/configuration/accounts/" + account + "/account", key_id, key)

if __name__ == "__main__":
    result = connect()
    print("Exness account connection successful.")
    for field in ("balance", "equity", "currency", "leverage"):
        if field in result:
            print(field + ": " + str(result[field]))
