"""Authenticated MT5 monitoring API backed by Firestore."""
import os, time, math
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
import firebase_admin
from firebase_admin import auth, credentials, firestore
firebase_admin.initialize_app(credentials.ApplicationDefault(), {"projectId": os.environ["FIREBASE_PROJECT_ID"]})
db = firestore.client()
app = FastAPI(docs_url=None, redoc_url=None)
class Snapshot(BaseModel):
    balance: float
    equity: float
    profit: float
    currency: str = Field(max_length=12)
    symbol: str = Field(pattern=r"^XAUUSD[a-zA-Z0-9._-]*$", max_length=40)
    bid: float = Field(gt=0, allow_inf_nan=False)
    ask: float = Field(gt=0, allow_inf_nan=False)
    positions: int = Field(ge=0)
    demo: bool
def identity(authorization):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in required")
    try:
        return auth.verify_id_token(authorization[7:], check_revoked=True)["uid"]
    except Exception:
        raise HTTPException(401, "Invalid session")
def document(uid):
    return db.collection("_mt5_snapshots").document(uid)
@app.get("/health")
def health():
    return {"status":"ok"}
@app.post("/api/snapshot")
def publish(data: Snapshot, authorization: str | None = Header(default=None)):
    uid = identity(authorization)
    document(uid).set({**data.model_dump(), "received_at": time.time()})
    return {"ok":True}
@app.get("/api/snapshot")
def read(authorization: str | None = Header(default=None)):
    uid = identity(authorization)
    entry = document(uid).get().to_dict()
    if not entry or time.time() - entry["received_at"] > 30:
        raise HTTPException(404, "No fresh MT5 snapshot")
    return entry
