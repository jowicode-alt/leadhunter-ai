"""Windows MT5 monitoring agent. Credentials stay on the Windows host."""
import os, time, requests
import MetaTrader5 as mt5
base = os.environ["JOWI_API_URL"].rstrip("/")
key = os.environ["FIREBASE_WEB_API_KEY"]
email = os.environ["JOWI_EMAIL"]
password = os.environ["JOWI_PASSWORD"]
login = int(os.environ["MT5_LOGIN"])
server = os.environ["MT5_SERVER"]
mt_password = os.environ["MT5_PASSWORD"]
if not base.startswith("https://"):
    raise RuntimeError("HTTPS required")
session = requests.Session()
refresh = None
def token():
    global refresh
    if refresh:
        r = session.post("https://securetoken.googleapis.com/v1/token",params={"key":key},data={"grant_type":"refresh_token","refresh_token":refresh},timeout=15)
        if r.ok:
            refresh = r.json()["refresh_token"]
            return r.json()["id_token"]
    r = session.post("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword",params={"key":key},json={"email":email,"password":password,"returnSecureToken":True},timeout=15)
    r.raise_for_status()
    refresh = r.json()["refreshToken"]
    return r.json()["idToken"]
if not mt5.initialize(login=login,server=server,password=mt_password,timeout=60000):
    raise RuntimeError("MT5 login failed")
try:
    while True:
        try:
            account = mt5.account_info()
            if account is None or account.login != login or account.server != server:
                raise RuntimeError("MT5 account mismatch")
            symbols = [s.name for s in mt5.symbols_get() if s.name.startswith("XAUUSD")]
            if len(symbols) != 1:
                raise RuntimeError("Select exactly one XAUUSD symbol in Market Watch")
            symbol = symbols[0]
            tick = mt5.symbol_info_tick(symbol)
            positions = mt5.positions_get()
            if tick is None or positions is None or not tick.time or not 0 <= time.time()-tick.time <= 30:
                raise RuntimeError("No fresh market data")
            payload = dict(balance=account.balance,equity=account.equity,profit=account.profit,currency=account.currency,symbol=symbol,bid=tick.bid,ask=tick.ask,positions=len(positions),demo=account.trade_mode == mt5.ACCOUNT_TRADE_MODE_DEMO)
            r = session.post(base+"/api/snapshot",json=payload,headers={"Authorization":"Bearer "+token()},timeout=15)
            r.raise_for_status()
        except Exception as e:
            print(type(e).__name__, flush=True)
        time.sleep(5)
finally:
    mt5.shutdown()
