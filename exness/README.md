# Exness read-only connection

This isolated connection test replaces neither the existing dashboard nor the MT5 bridge yet. It discovers the Exness account access point and reads account configuration. It cannot submit orders.

Install Python 3.11+, requests and cryptography. Set these variables in a trusted backend secret store, never in GitHub or browser code:

- EXN_API_KEY
- EXN_PRIVATE_KEY
- EXN_ACCOUNT_ID
- EXN_DISCOVERY_BASE_URL (HTTPS host from Exness Key Management DNS widget)

Run: python exness/read_only.py

Use a separate Trading Read-only key for the connection test. Full access credentials can place real orders and must not be exposed. No real credentials are committed here.

This module is not a Firebase endpoint. Production integration requires Firebase authentication, per-user encrypted credential storage, authorization checks, and a server deployment. No live trading or order endpoint is implemented.
