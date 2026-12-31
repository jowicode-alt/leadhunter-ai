# Jowi PrimeBot

PrimeBot's current flow is account creation → connect your own Exness Trading API account → verify account data. There is no subscription or payment step.

## Current integration stage

- Firebase email/password sign-in.
- Authenticated, user-initiated Exness read-only connection through the Cloudflare Worker.
- Exness API requests are signed server-side with Ed25519.
- The private signing key is sent only over HTTPS for user-requested connection or analysis requests, used in memory, and not persisted by this Worker.
- The connection endpoint reads account configuration and current account state.
- User-triggered market analysis reads Exness candle history and calculates EMA 9/21, RSI 14 and ATR 14 levels.
- Analysis uses the latest completed candle and returns BUY, SELL or WAIT signals; it does not place, change or cancel orders.
- Automated order execution remains disabled.

## Required setup before connecting

1. In Firebase project `leadhunter-ai-8ac33`, create or open the Web app and copy its Web API key.
2. Put that key into `config.js` as `firebaseConfig.apiKey` so the website can sign users in. This key is a Firebase client configuration value, not a broker credential.
3. In Cloudflare, open Worker `leadhunter-ai` → Settings → Variables and Secrets. Add `FIREBASE_WEB_API_KEY` as an encrypted secret using the same Firebase Web API key. The Worker uses it to validate Firebase sign-in tokens before accepting a broker connection.
4. Ensure Firebase Authentication has Email/Password enabled.
5. In Exness Key Management, create a Trading API key with read-only access to the intended trading account. Copy the API key identifier, the private signing key, account number, and HTTPS discovery host shown in the DNS widget. Do not put the private key in GitHub, source code, or chat.
6. Deploy the Worker after setting the secret. The website is hosted separately on Firebase Hosting; deploy the latest repository web files there after the Firebase config is set.

## Connect from the website

Sign in, enter the Exness account number, API key identifier, private signing key and discovery HTTPS host, then select **Verify Exness connection (read-only)**. The private key field is cleared after the request. Credentials are not stored by this endpoint, so a future verification requires entering them again.

The Worker accepts broker requests only from authenticated Firebase users and the configured Firebase Hosting origin. It checks the account access point returned by Exness against trusted HTTPS Exness domains and does not follow redirects.

## Tests

Run `npm test`. Tests include the existing paper-engine checks plus an Ed25519 signature test vector and Exness host validation.

## Important limitations

- Standard MT4/MT5 accounts are not supported by the Exness Trading API; use an eligible Exness platform-based trading account. See the [Exness API eligibility guide](https://get.exness.help/hc/en-us/articles/27866287512476-Exness-API).
- No 24/7 worker loop is running. This is a user-initiated connection request.
- Signal analysis is implemented, but automated order execution, persistent credential vault and multi-account database have not been implemented.
- Cloudflare Worker quotas and Firebase service limits still apply.
