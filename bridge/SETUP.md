# Windows MT5 monitoring
Install Python 64-bit and the Exness MT5 terminal on Windows. Select exactly one XAUUSD symbol in Market Watch.
Run: py -m pip install -r requirements-windows.txt
Set environment variables JOWI_API_URL (Firebase hosting URL), FIREBASE_WEB_API_KEY, JOWI_EMAIL, JOWI_PASSWORD, MT5_LOGIN, MT5_SERVER, MT5_PASSWORD. Then run py agent.py.
Use the same Jowi login on the phone dashboard. Do not commit credentials or share them. Use a dedicated account for testing.
This agent only publishes account metrics. It does not place orders. Automatic execution and direct phone-to-MT5 credential enrollment are not implemented.
