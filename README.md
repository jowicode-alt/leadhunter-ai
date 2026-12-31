# Jowi PrimeBot

Mobile-first multi-user trading platform preview.

Workflow: Create account → Connect MT5 → Run bot. No subscription or payment gateway.

## Current state

Static UI only. Authentication, broker connectivity, live quotes and automated execution are not implemented. No credentials are collected and no real orders can be sent.

## Planned architecture

- Firebase Authentication for user identity.
- Separate authenticated backend for broker connections and bot control.
- Per-user account isolation, encrypted credentials and secret management.
- Exness MT5 integration first, using a verified supported connection method.
- Read-only demo connection and quote verification before any execution capability.
- Explicit opt-in, account-specific risk limits, stop controls, trade audit logs and reconciliation before live trading.
- No hardcoded broker account or server. Users choose their own account.
- Firebase Hosting serves the UI only; it does not run the persistent trading engine.

## Deployment

Firebase Hosting project: leadhunter-ai-8ac33. Static preview deployment does not imply a working broker connection.