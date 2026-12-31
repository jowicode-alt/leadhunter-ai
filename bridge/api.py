"""Read-only MT5 snapshot API. No trading endpoints or broker passwords."""
import os, time, threading
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
import firebase_admin
from firebase_admin import auth, credentials

firebase_admin.initialize_app(credentials.ApplicationDefault(), {"projectId": os.environ["FIREBASE_PROJECT_ID"]})
app = FastAPI(docs_url=None, redoc_url=None)
snapshots = {}
lock = threading.Lock()

class Snapshot(BaseModel):
    balance: float
    equity: float
    profit: float
    currency: str = Field(max_length=12)
    symbol: str = Field(pattern=r"^XAUUSD[a-zA-Z0-9._-]*$", max_length=40)
    bid: float = Field(gt=0)
    ask: float = Field(gt=0)
    positions: int = Field(ge=0)
    demo: bool

def identity(authorization: str | None):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in required")
    try:
        return auth.verify_id_token(authorization[7:], check_revoked=True)["uid"]
    except Exception:
        raise HTTPException(401, "Invalid session")

@app.get("/health")
def health():
    return {"status":"ok"}

@app.post("/api/snapshot")
def publish(data: Snapshot, authorization: str | None = Header(default=None)):
    uid = identity(authorization)
    with lock:
        snapshots[uid] = (time.time(), data.model_dump())
    return {"ok": True}

@app.get("/api/snapshot")
def read(authorization: str | None = Header(default=None)):
    uid = identity(authorization)
    with lock:
        entry = snapshots.get(uid)
    if not entry or time.time() - entry[0] > 30:
        raise HTTPException(404, "No fresh MT5 snapshot")
    return entry[1]
