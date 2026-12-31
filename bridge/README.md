# Read-only demo MT5 bridge

The API verifies Firebase ID tokens, partitions snapshots by UID, and expires them after 30 seconds. It stores snapshots in memory only. No order or password endpoints exist.

Run API with FIREBASE_PROJECT_ID and Google application default credentials: uvicorn api:app --host 127.0.0.1 --port 8000. Put behind an authenticated TLS reverse proxy or private tunnel. Do not expose plain HTTP.

Windows agent requires a running MT5 terminal logged into a demo account, exactly one XAUUSD symbol selected in Market Watch, JOWI_API_URL and JOWI_ID_TOKEN_FILE containing a short-lived Firebase ID token for the same user. Refresh that file before token expiry; do not commit tokens. The current agent is a development bridge, not unattended production infrastructure. MT5 Python requires Windows and the desktop terminal; a cloud Windows host is still needed for phone-off operation.

Install requirements separately on API and Windows agent. This prototype has no credential vault, persistent account registry, automatic reconnect, or execution. It is not deployed or tested against Exness. A production agent identity and token refresh mechanism are required before scaling to multiple accounts or unattended operation.
