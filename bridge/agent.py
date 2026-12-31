"""Windows MT5 terminal bridge. Requires a logged-in terminal."""
import os, time, requests
import MetaTrader5 as mt5

url = os.environ["JOWI_API_URL"].rstrip("/") + "/api/snapshot"
token_file = os.environ["JOWI_ID_TOKEN_FILE"]
if not url.startswith("https://") and not url.startswith("http://localhost:"):
    raise RuntimeError("HTTPS required")
if not mt5.initialize():
    raise RuntimeError("MT5 terminal initialization failed")
try:
    while True:
        try:
            account = mt5.account_info()
            if account is None or account.trade_mode not in (mt5.ACCOUNT_TRADE_MODE_DEMO, mt5.ACCOUNT_TRADE_MODE_REAL):
                raise RuntimeError("Unsupported account mode")
            symbols = [s.name for s in mt5.symbols_get() if s.name.startswith("XAUUSD")]
            if len(symbols) != 1:
                raise RuntimeError("Select exactly one XAUUSD symbol in Market Watch")
            symbol = symbols[0]
            tick = mt5.symbol_info_tick(symbol)
            positions = mt5.positions_get()
            if tick is None or positions is None or not tick.time or time.time()-tick.time>30:
                raise RuntimeError("No fresh market data")
            with open(token_file) as f:
                token = f.read().strip()
            payload = dict(balance=account.balance,equity=account.equity,profit=account.profit,currency=account.currency,symbol=symbol,bid=tick.bid,ask=tick.ask,positions=len(positions),demo=account.trade_mode == mt5.ACCOUNT_TRADE_MODE_DEMO)
            r = requests.post(url,json=payload,headers={"Authorization":"Bearer "+token},timeout=10)
            r.raise_for_status()
        except Exception as e:
            print(type(e).__name__, flush=True)
        time.sleep(5)
finally:
    mt5.shutdown()
