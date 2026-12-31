# Jowi PrimeBot

Workflow: Create account → Connect MT5 → Run bot. No payment requirement.

Email/password registration and login are implemented with Firebase Authentication. Enable Email/Password in Firebase Authentication and configure the repository secret FIREBASE_WEB_API_KEY from the Firebase web app configuration. Deployments intentionally fail without it. Existing Firebase hosting service account secret is also required.

MT5 connection and execution are not implemented. No broker credentials are collected and no real orders can be placed. Next: implement isolated authenticated broker backend, verify demo read-only connection, then risk controls and execution.

Firebase Hosting project: leadhunter-ai-8ac33. Run npm test before deployment.
