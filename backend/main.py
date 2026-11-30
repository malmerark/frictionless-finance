import psycopg2
from psycopg2.extras import RealDictCursor
import json
import random
import re
import urllib.request
import uuid
from datetime import datetime
from fastapi import FastAPI, HTTPException, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # The wildcard "*" allows your dynamic Vercel frontend URL to connect
    allow_credentials=False, 
    allow_methods=["*"],  # Allows POST, GET, OPTIONS, etc.
    allow_headers=["*"],
)

# 💥 FIX: Cloud IPv4 Pooler (DSN Format)
DB_URL = "host=aws-1-ap-southeast-2.pooler.supabase.com port=5432 dbname=postgres user=postgres.ufyhvefycigthptuaoss password='ja%72mv/y/gF/TY'"

_tables_ensured = False

def _connect():
    return psycopg2.connect(DB_URL)

def ensure_tables():
    global _tables_ensured
    if _tables_ensured:
        return
    db = _connect()
    try:
        cursor = db.cursor()
        cursor.execute('''
    CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        amount INTEGER,
        description TEXT,
        category TEXT,
        is_split BOOLEAN,
        split_amount INTEGER,
        owed_by TEXT,
        created_at TEXT,
        is_settled BOOLEAN DEFAULT false,
        currency TEXT DEFAULT 'IDR'
    )
''')
        cursor.execute('''
    CREATE TABLE IF NOT EXISTS settings (
        user_id TEXT PRIMARY KEY,
        total_limit INTEGER,
        food_limit INTEGER,
        fuel_limit INTEGER,
        maint_limit INTEGER,
        default_currency TEXT DEFAULT 'IDR',
        manual_fx_rate NUMERIC
    )
''')
        cursor.execute('''
    CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        icon TEXT,
        keywords TEXT,
        budget_limit INTEGER DEFAULT 0,
        is_default BOOLEAN DEFAULT false,
        sort_order INTEGER DEFAULT 0,
        created_at TEXT
    )
''')
        cursor.execute("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'IDR'")
        cursor.execute("ALTER TABLE settings ADD COLUMN IF NOT EXISTS default_currency TEXT DEFAULT 'IDR'")
        cursor.execute("ALTER TABLE settings ADD COLUMN IF NOT EXISTS manual_fx_rate NUMERIC")
        cursor.execute('''
    CREATE TABLE IF NOT EXISTS fx_rates (
        pair TEXT PRIMARY KEY,
        rate NUMERIC,
        fetched_at TEXT,
        source TEXT
    )
''')
        cursor.execute('''
    CREATE TABLE IF NOT EXISTS shared_ledgers (
        id TEXT PRIMARY KEY,
        name TEXT,
        invite_code TEXT UNIQUE,
        created_by TEXT,
        created_at TEXT
    )
''')
        cursor.execute('''
    CREATE TABLE IF NOT EXISTS ledger_members (
        ledger_id TEXT,
        user_id TEXT,
        display_name TEXT,
        joined_at TEXT,
        PRIMARY KEY (ledger_id, user_id)
    )
''')
        cursor.execute("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS ledger_id TEXT")
        db.commit()
    finally:
        db.close()
    _tables_ensured = True

def get_db():
    ensure_tables()
    return _connect()

def _fetch_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": "FrictionlessFinance/1.0"})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _cache_fx_rate(db, rate, date, source):
    cursor = db.cursor()
    cursor.execute(
        "INSERT INTO fx_rates (pair, rate, fetched_at, source) VALUES (%s, %s, %s, %s) "
        "ON CONFLICT (pair) DO UPDATE SET rate = EXCLUDED.rate, fetched_at = EXCLUDED.fetched_at, source = EXCLUDED.source",
        ("CNY_IDR", rate, str(date), source),
    )
    db.commit()


def get_cny_idr_rate(db, user_id):
    """IDR per 1 CNY. Manual override (per-user settings) wins, then
    Frankfurter, then open.er-api, then the last cached rate."""
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT manual_fx_rate FROM settings WHERE user_id = %s", (user_id,))
    row = cursor.fetchone()
    if row and row["manual_fx_rate"]:
        return {"rate": float(row["manual_fx_rate"]), "date": datetime.now().date().isoformat(), "source": "manual"}
    try:
        data = _fetch_json("https://api.frankfurter.dev/v1/latest?base=CNY&symbols=IDR")
        rate = float(data["rates"]["IDR"])
        date = data.get("date") or datetime.now().date().isoformat()
        _cache_fx_rate(db, rate, date, "frankfurter")
        return {"rate": rate, "date": date, "source": "frankfurter"}
    except Exception:
        pass
    try:
        data = _fetch_json("https://open.er-api.com/v6/latest/CNY")
        rate = float(data["rates"]["IDR"])
        try:
            date = datetime.strptime(data["time_last_update_utc"], "%a, %d %b %Y %H:%M:%S %z").date().isoformat()
        except Exception:
            date = datetime.now().date().isoformat()
        _cache_fx_rate(db, rate, date, "open.er-api")
        return {"rate": rate, "date": date, "source": "open.er-api"}
    except Exception:
        pass
    cursor.execute("SELECT rate, fetched_at, source FROM fx_rates WHERE pair = %s", ("CNY_IDR",))
    cached = cursor.fetchone()
    if cached:
        return {"rate": float(cached["rate"]), "date": cached["fetched_at"], "source": "cached:" + (cached["source"] or "unknown")}
    raise HTTPException(status_code=503, detail="Exchange rate unavailable. Check your connection and try again.")


def get_default_currency(db, user_id):
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT default_currency FROM settings WHERE user_id = %s", (user_id,))
    row = cursor.fetchone()
    if row and row["default_currency"] in ("IDR", "CNY"):
        return row["default_currency"]
    return "IDR"


DEFAULT_CATEGORIES = [
    ("Food", "🍔", "soto,ayam,makan,cafe,nasi,nasgor,minum", 1920000, False),
    ("Fuel", "🏍️", "fuel,bensin,pertamax,parkir,gojek", 168000, False),
    ("Dorm", "🏠", "dorm,kos,rusunawa,listrik,laundry", 0, False),
    ("Maintenance", "⚙️", "", 412000, True),
]

def category_label(cat):
    return f"{cat['name']} {cat['icon']}".strip() if cat.get("icon") else cat["name"]

def ensure_categories(db, user_id):
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT id FROM categories WHERE user_id = %s LIMIT 1", (user_id,))
    if cursor.fetchone():
        return
    cursor.execute("SELECT food_limit, fuel_limit, maint_limit FROM settings WHERE user_id = %s", (user_id,))
    row = cursor.fetchone()
    limits = {"Food": 1920000, "Fuel": 168000, "Dorm": 0, "Maintenance": 412000}
    if row:
        limits = {"Food": row["food_limit"] or 0, "Fuel": row["fuel_limit"] or 0, "Dorm": 0, "Maintenance": row["maint_limit"] or 0}
    for i, (name, icon, keywords, default_limit, is_default) in enumerate(DEFAULT_CATEGORIES):
        cursor.execute(
            "INSERT INTO categories (id, user_id, name, icon, keywords, budget_limit, is_default, sort_order, created_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (str(uuid.uuid4()), user_id, name, icon, keywords, limits[name], is_default, i, datetime.now().isoformat()),
        )
    db.commit()

def get_categories(db, user_id):
    ensure_categories(db, user_id)
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT * FROM categories WHERE user_id = %s ORDER BY sort_order ASC, created_at ASC", (user_id,))
    rows = [dict(r) for r in cursor.fetchall()]
    for r in rows:
        r["label"] = category_label(r)
    return rows

def categorize(text, desc, categories):
    for cat in categories:
        if f"#{cat['name'].lower()}" in text:
            return cat["label"]
        keywords = [k.strip() for k in (cat["keywords"] or "").split(",") if k.strip()]
        if keywords and any(w in desc for w in keywords):
            return cat["label"]
    for cat in categories:
        if cat["is_default"]:
            return cat["label"]
    return "Maintenance ⚙️"


def parse_shorthand_amount(num_str: str, has_k: bool) -> int:
    """Parse a shorthand amount token.

    With a 'k' suffix the part before it is a decimal: '26.5k' -> 26500,
    '13,25k' -> 13250. Without 'k', dots/commas in groups of three are
    Indonesian thousands separators: '26.500' -> 26500, '13,250' -> 13250.
    Anything else falls back to a plain number ('2.5' -> 2, as before).
    """
    if has_k:
        return int(round(float(num_str.replace(",", ".")) * 1000))
    if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", num_str):
        return int(num_str.replace(".", "").replace(",", ""))
    return int(float(num_str.replace(",", ".")))

class TransactionInput(BaseModel):
    text: str
    ledger_id: Optional[str] = None

class LedgerInput(BaseModel):
    name: str
    display_name: Optional[str] = None

class JoinInput(BaseModel):
    code: str
    display_name: Optional[str] = None

class SettleInput(BaseModel):
    amount: Optional[int] = None
    to_user_id: Optional[str] = None

class SettingsInput(BaseModel):
    total_limit: int
    food_limit: Optional[int] = None
    fuel_limit: Optional[int] = None
    maint_limit: Optional[int] = None
    default_currency: Optional[str] = None
    manual_fx_rate: Optional[float] = None

class CategoryInput(BaseModel):
    name: str
    icon: str = ""
    keywords: str = ""
    budget_limit: int = 0

class CategoryUpdate(BaseModel):
    name: Optional[str] = None
    icon: Optional[str] = None
    keywords: Optional[str] = None
    budget_limit: Optional[int] = None

# 💥 NEW: Every route now demands the x-user-id from the frontend
@app.post("/api/add")
def add_transaction(data: TransactionInput, x_user_id: str = Header(...)):
    text = data.text.lower()
    i_owe = text.startswith("owe ")
    explicit_currency = None
    if "¥" in text or "cny" in text or "rmb" in text:
        explicit_currency = "CNY"
    elif re.search(r'\b(idr|rp)\b', text) or re.search(r'\d\s*(idr|rp)\b', text):
        explicit_currency = "IDR"

    match = re.search(r'(\d+(?:[.,]\d+)?)\s*k?', text)
    if not match:
        raise HTTPException(status_code=400, detail="Could not find an amount.")

    amount = parse_shorthand_amount(match.group(1), 'k' in match.group(0))

    owed_by = None
    split_amount = 0
    person_match = re.search(r'@(\w+)(?:\s+(\d+(?:[.,]\d+)?)\s*k?)?', text)

    if person_match:
        owed_by = person_match.group(1).capitalize()
        if i_owe:
            split_amount = -amount 
        elif person_match.group(2):
            split_amount = parse_shorthand_amount(person_match.group(2), 'k' in person_match.group(0))
        else:
            split_amount = int(amount / 2)

    is_split = owed_by is not None
    desc = text.replace(match.group(0), '', 1).strip()
    if i_owe: desc = desc.replace('owe', '', 1).strip()
    if person_match: desc = desc.replace(person_match.group(0), '').strip()
    desc = re.sub(r'#\w+', '', desc).strip()
    desc = re.sub(r'¥|\bcny\b|\brmb\b|\bidr\b|\brp\b', '', desc).strip()

    if not desc: desc = "General Expense"

    transaction_id = str(uuid.uuid4())
    created_at = datetime.now().isoformat()

    db = get_db()
    ledger_id = data.ledger_id or None
    if ledger_id and not _is_member(db, ledger_id, x_user_id):
        db.close()
        raise HTTPException(status_code=403, detail="Not a member of this ledger.")
    category = categorize(text, desc, get_categories(db, x_user_id))
    currency = explicit_currency or get_default_currency(db, x_user_id)
    cursor = db.cursor()
    cursor.execute(
        """INSERT INTO transactions 
        (id, user_id, amount, description, category, is_split, split_amount, owed_by, created_at, currency, ledger_id) 
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
        (transaction_id, x_user_id, amount, desc, category, is_split, split_amount, owed_by, created_at, currency, ledger_id)
    )
    db.commit()
    db.close()

    return {"status": "success"}

@app.get("/api/transactions")
def get_transactions(ledger_id: Optional[str] = None, x_user_id: str = Header(...)):
    db = get_db()
    cursor = db.cursor(cursor_factory=RealDictCursor)
    if ledger_id:
        if not _is_member(db, ledger_id, x_user_id):
            db.close()
            raise HTTPException(status_code=403, detail="Not a member of this ledger.")
        cursor.execute("SELECT * FROM transactions WHERE ledger_id = %s ORDER BY created_at DESC", (ledger_id,))
    else:
        cursor.execute("SELECT * FROM transactions WHERE user_id = %s AND ledger_id IS NULL ORDER BY created_at DESC", (x_user_id,))
    rows = cursor.fetchall()
    db.close()
    return rows

@app.put("/api/transactions/{transaction_id}")
def update_transaction(transaction_id: str, data: TransactionInput, x_user_id: str = Header(...)):
    text = data.text.lower()
    i_owe = text.startswith("owe ")
    explicit_currency = None
    if "¥" in text or "cny" in text or "rmb" in text:
        explicit_currency = "CNY"
    elif re.search(r'\b(idr|rp)\b', text) or re.search(r'\d\s*(idr|rp)\b', text):
        explicit_currency = "IDR"

    match = re.search(r'(\d+(?:[.,]\d+)?)\s*k?', text)
    if not match:
        raise HTTPException(status_code=400, detail="Could not find an amount.")

    amount = parse_shorthand_amount(match.group(1), 'k' in match.group(0))

    owed_by = None
    split_amount = 0
    person_match = re.search(r'@(\w+)(?:\s+(\d+(?:[.,]\d+)?)\s*k?)?', text)

    if person_match:
        owed_by = person_match.group(1).capitalize()
        if i_owe:
            split_amount = -amount 
        elif person_match.group(2):
            split_amount = parse_shorthand_amount(person_match.group(2), 'k' in person_match.group(0))
        else:
            split_amount = int(amount / 2)

    is_split = owed_by is not None
    desc = text.replace(match.group(0), '', 1).strip()
    if i_owe: desc = desc.replace('owe', '', 1).strip()
    if person_match: desc = desc.replace(person_match.group(0), '').strip()
    desc = re.sub(r'#\w+', '', desc).strip()
    desc = re.sub(r'¥|\bcny\b|\brmb\b|\bidr\b|\brp\b', '', desc).strip()
    if not desc: desc = "General Expense"

    db = get_db()
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT user_id, ledger_id FROM transactions WHERE id = %s", (transaction_id,))
    row = cursor.fetchone()
    if not row:
        db.close()
        raise HTTPException(status_code=404, detail="Transaction not found.")
    if row["ledger_id"]:
        if not _is_member(db, row["ledger_id"], x_user_id) or row["user_id"] != x_user_id:
            db.close()
            raise HTTPException(status_code=403, detail="Only the payer can edit an entry in a shared ledger.")
    elif row["user_id"] != x_user_id:
        db.close()
        raise HTTPException(status_code=403, detail="Not your entry.")
    category = categorize(text, desc, get_categories(db, x_user_id))
    cursor = db.cursor()
    currency = explicit_currency or get_default_currency(db, x_user_id)
    cursor.execute("""
        UPDATE transactions 
        SET amount = %s, description = %s, category = %s, is_split = %s, split_amount = %s, owed_by = %s, currency = %s
        WHERE id = %s AND user_id = %s
    """, (amount, desc, category, is_split, split_amount, owed_by, currency, transaction_id, x_user_id))
    db.commit()
    db.close()

    return {"status": "success"}

@app.delete("/api/transactions/{transaction_id}")
def delete_transaction(transaction_id: str, x_user_id: str = Header(...)):
    db = get_db()
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT user_id, ledger_id FROM transactions WHERE id = %s", (transaction_id,))
    row = cursor.fetchone()
    if not row:
        db.close()
        raise HTTPException(status_code=404, detail="Transaction not found.")
    if row["ledger_id"]:
        if not _is_member(db, row["ledger_id"], x_user_id) or row["user_id"] != x_user_id:
            db.close()
            raise HTTPException(status_code=403, detail="Only the payer can delete an entry in a shared ledger.")
    elif row["user_id"] != x_user_id:
        db.close()
        raise HTTPException(status_code=403, detail="Not your entry.")
    cursor = db.cursor()
    cursor.execute("DELETE FROM transactions WHERE id = %s AND user_id = %s", (transaction_id, x_user_id))
    db.commit()
    db.close()
    return {"status": "success"}

@app.put("/api/transactions/{transaction_id}/settle")
async def toggle_settle_transaction(transaction_id: str, x_user_id: str = Header(...)):
    db = get_db()
    cursor = db.cursor()
    cursor.execute("""
        UPDATE transactions 
        SET is_settled = NOT is_settled 
        WHERE id = %s AND user_id = %s
    """, (transaction_id, x_user_id))
    db.commit()
    db.close()
    return {"message": "Debt settled status toggled!"}

@app.get("/api/settings")
def get_settings(x_user_id: str = Header(...)):
    db = get_db()
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT * FROM settings WHERE user_id = %s", (x_user_id,))
    row = cursor.fetchone()

    # 💥 NEW: Auto-generate a fresh profile if this is a brand new user signing up
    if not row:
        cursor.execute(
                "INSERT INTO settings (user_id, total_limit, food_limit, fuel_limit, maint_limit) VALUES (%s, 0, 0, 0, 0)",
                (x_user_id,)
            )
        db.commit()
        cursor.execute("SELECT * FROM settings WHERE user_id = %s", (x_user_id,))
        row = cursor.fetchone()

    db.close()
    return dict(row)

@app.put("/api/settings")
def update_settings(data: SettingsInput, x_user_id: str = Header(...)):
    db = get_db()
    cursor = db.cursor()
    cursor.execute(
        "UPDATE settings SET total_limit = %s, default_currency = COALESCE(%s, default_currency), manual_fx_rate = %s WHERE user_id = %s",
        (data.total_limit, data.default_currency, data.manual_fx_rate, x_user_id),
    )
    db.commit()
    db.close()
    return {"status": "success"}

@app.get("/api/fx-rates")
def get_fx_rates(x_user_id: str = Header(...)):
    db = get_db()
    try:
        info = get_cny_idr_rate(db, x_user_id)
    finally:
        db.close()
    return {"base": "CNY", "rates": {"IDR": info["rate"]}, "date": info["date"], "source": info["source"]}


@app.get("/api/categories")
def list_categories(x_user_id: str = Header(...)):
    db = get_db()
    cats = get_categories(db, x_user_id)
    db.close()
    return cats

@app.post("/api/categories")
def create_category(data: CategoryInput, x_user_id: str = Header(...)):
    db = get_db()
    cats = get_categories(db, x_user_id)
    sort_order = max([c["sort_order"] or 0 for c in cats], default=-1) + 1
    category_id = str(uuid.uuid4())
    cursor = db.cursor()
    cursor.execute(
        "INSERT INTO categories (id, user_id, name, icon, keywords, budget_limit, is_default, sort_order, created_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (category_id, x_user_id, data.name.strip(), data.icon or "", (data.keywords or "").lower(), data.budget_limit, False, sort_order, datetime.now().isoformat()),
    )
    db.commit()
    db.close()
    return {"status": "success", "id": category_id}

@app.put("/api/categories/{category_id}")
def update_category(category_id: str, data: CategoryUpdate, x_user_id: str = Header(...)):
    db = get_db()
    cats = get_categories(db, x_user_id)
    cat = next((c for c in cats if c["id"] == category_id), None)
    if not cat:
        db.close()
        raise HTTPException(status_code=404, detail="Category not found.")
    old_label = cat["label"]
    new_name = data.name.strip() if data.name else cat["name"]
    new_icon = data.icon if data.icon is not None else cat["icon"]
    new_label = f"{new_name} {new_icon}".strip() if new_icon else new_name
    cursor = db.cursor()
    cursor.execute(
        "UPDATE categories SET name = %s, icon = %s, keywords = %s, budget_limit = %s WHERE id = %s AND user_id = %s",
        (new_name, new_icon, (data.keywords.lower() if data.keywords is not None else cat["keywords"]), data.budget_limit if data.budget_limit is not None else cat["budget_limit"], category_id, x_user_id),
    )
    if new_label != old_label:
        cursor.execute("UPDATE transactions SET category = %s WHERE user_id = %s AND category = %s", (new_label, x_user_id, old_label))
    db.commit()
    db.close()
    return {"status": "success"}

@app.delete("/api/categories/{category_id}")
def delete_category(category_id: str, x_user_id: str = Header(...)):
    db = get_db()
    cats = get_categories(db, x_user_id)
    cat = next((c for c in cats if c["id"] == category_id), None)
    if not cat:
        db.close()
        raise HTTPException(status_code=404, detail="Category not found.")
    if cat["is_default"]:
        db.close()
        raise HTTPException(status_code=400, detail="The default category cannot be deleted.")
    default_cat = next((c for c in cats if c["is_default"]), None)
    default_label = default_cat["label"] if default_cat else "Maintenance ⚙️"
    cursor = db.cursor()
    cursor.execute("SELECT COUNT(*) FROM transactions WHERE user_id = %s AND category = %s", (x_user_id, cat["label"]))
    reassigned = cursor.fetchone()[0]
    cursor.execute("UPDATE transactions SET category = %s WHERE user_id = %s AND category = %s", (default_label, x_user_id, cat["label"]))
    cursor.execute("DELETE FROM categories WHERE id = %s AND user_id = %s", (category_id, x_user_id))
    db.commit()
    db.close()
    return {"status": "success", "reassigned": reassigned, "default_category": default_label}


INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

def _new_invite_code(db):
    cursor = db.cursor()
    for _ in range(5):
        code = "".join(random.choice(INVITE_ALPHABET) for _ in range(6))
        cursor.execute("SELECT id FROM shared_ledgers WHERE invite_code = %s", (code,))
        if not cursor.fetchone():
            return code
    raise HTTPException(status_code=500, detail="Could not generate an invite code. Try again.")

def _get_members(db, ledger_id):
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT user_id, display_name FROM ledger_members WHERE ledger_id = %s ORDER BY joined_at ASC", (ledger_id,))
    return [dict(r) for r in cursor.fetchall()]

def _is_member(db, ledger_id, user_id):
    cursor = db.cursor()
    cursor.execute("SELECT 1 FROM ledger_members WHERE ledger_id = %s AND user_id = %s", (ledger_id, user_id))
    return cursor.fetchone() is not None

def _get_ledger(db, ledger_id):
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT * FROM shared_ledgers WHERE id = %s", (ledger_id,))
    row = cursor.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Ledger not found.")
    return dict(row)

def _compute_balances(db, ledger_id):
    """Net per member id. Positive net = others owe this member."""
    members = _get_members(db, ledger_id)
    nets = {m["user_id"]: 0 for m in members}
    by_name = {m["display_name"].lower(): m["user_id"] for m in members}
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT * FROM transactions WHERE ledger_id = %s", (ledger_id,))
    for t in cursor.fetchall():
        if t["is_settled"]:
            continue
        if not t["is_split"] or not t["owed_by"]:
            continue
        owed_id = by_name.get(t["owed_by"].lower())
        if owed_id is None or t["user_id"] not in nets:
            continue
        s = t["split_amount"] or 0
        if s > 0:
            nets[t["user_id"]] += s
            nets[owed_id] -= s
        elif s < 0:
            nets[t["user_id"]] -= abs(s)
            nets[owed_id] += abs(s)
    return members, nets

@app.post("/api/ledgers")
def create_ledger(data: LedgerInput, x_user_id: str = Header(...)):
    name = (data.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="A ledger name is required.")
    display_name = (data.display_name or "").strip() or x_user_id
    db = get_db()
    ledger_id = str(uuid.uuid4())
    code = _new_invite_code(db)
    cursor = db.cursor()
    cursor.execute(
        "INSERT INTO shared_ledgers (id, name, invite_code, created_by, created_at) VALUES (%s, %s, %s, %s, %s)",
        (ledger_id, name, code, x_user_id, datetime.now().isoformat()),
    )
    cursor.execute(
        "INSERT INTO ledger_members (ledger_id, user_id, display_name, joined_at) VALUES (%s, %s, %s, %s)",
        (ledger_id, x_user_id, display_name, datetime.now().isoformat()),
    )
    db.commit()
    db.close()
    return {"id": ledger_id, "name": name, "invite_code": code, "invite_link": f"https://frictionless-finance.vercel.app/?join={code}"}

@app.get("/api/ledgers")
def list_ledgers(x_user_id: str = Header(...)):
    db = get_db()
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute(
        "SELECT l.* FROM shared_ledgers l JOIN ledger_members m ON m.ledger_id = l.id WHERE m.user_id = %s ORDER BY l.created_at ASC",
        (x_user_id,),
    )
    ledgers = [dict(r) for r in cursor.fetchall()]
    out = []
    for led in ledgers:
        out.append({"id": led["id"], "name": led["name"], "invite_code": led["invite_code"], "members": _get_members(db, led["id"])})
    db.close()
    return out

@app.post("/api/ledgers/join")
def join_ledger(data: JoinInput, x_user_id: str = Header(...)):
    code = (data.code or "").strip().upper()
    display_name = (data.display_name or "").strip() or x_user_id
    db = get_db()
    cursor = db.cursor(cursor_factory=RealDictCursor)
    cursor.execute("SELECT * FROM shared_ledgers WHERE invite_code = %s", (code,))
    row = cursor.fetchone()
    if not row:
        db.close()
        raise HTTPException(status_code=404, detail="Invite code not found.")
    ledger = dict(row)
    if not _is_member(db, ledger["id"], x_user_id):
        cursor = db.cursor()
        cursor.execute(
            "INSERT INTO ledger_members (ledger_id, user_id, display_name, joined_at) VALUES (%s, %s, %s, %s)",
            (ledger["id"], x_user_id, display_name, datetime.now().isoformat()),
        )
        db.commit()
    members = _get_members(db, ledger["id"])
    db.close()
    return {"id": ledger["id"], "name": ledger["name"], "invite_code": ledger["invite_code"], "members": members}

@app.get("/api/ledgers/{ledger_id}/balances")
def get_balances(ledger_id: str, x_user_id: str = Header(...)):
    db = get_db()
    try:
        _get_ledger(db, ledger_id)
        if not _is_member(db, ledger_id, x_user_id):
            raise HTTPException(status_code=403, detail="Not a member of this ledger.")
        members, nets = _compute_balances(db, ledger_id)
        names = {m["user_id"]: m["display_name"] for m in members}
        out_members = [{"user_id": m["user_id"], "display_name": m["display_name"], "net": nets[m["user_id"]]} for m in members]
        nonzero = [(uid, n) for uid, n in nets.items() if n != 0]
        pair = None
        if len(nonzero) == 2:
            (u1, n1), (u2, n2) = nonzero
            if n1 < 0 and n2 > 0:
                pair = {"debtor_id": u1, "debtor_name": names[u1], "creditor_id": u2, "creditor_name": names[u2], "amount": abs(n1)}
            elif n2 < 0 and n1 > 0:
                pair = {"debtor_id": u2, "debtor_name": names[u2], "creditor_id": u1, "creditor_name": names[u1], "amount": abs(n2)}
        return {"members": out_members, "pair": pair}
    finally:
        db.close()

@app.post("/api/ledgers/{ledger_id}/settle")
def settle_ledger(ledger_id: str, data: SettleInput, x_user_id: str = Header(...)):
    db = get_db()
    try:
        _get_ledger(db, ledger_id)
        if not _is_member(db, ledger_id, x_user_id):
            raise HTTPException(status_code=403, detail="Not a member of this ledger.")
        members, nets = _compute_balances(db, ledger_id)
        names = {m["user_id"]: m["display_name"] for m in members}
        nonzero = [(uid, n) for uid, n in nets.items() if n != 0]
        if not nonzero:
            raise HTTPException(status_code=400, detail="Nothing is owed in this ledger.")
        debtors = [uid for uid, n in nonzero if n < 0]
        creditors = [uid for uid, n in nonzero if n > 0]
        if not debtors or not creditors:
            raise HTTPException(status_code=400, detail="Nothing is owed in this ledger.")
        debtor_id = x_user_id if x_user_id in debtors else debtors[0]
        creditor_id = data.to_user_id or creditors[0]
        if creditor_id == debtor_id:
            raise HTTPException(status_code=400, detail="Cannot settle with yourself.")
        if creditor_id not in nets:
            raise HTTPException(status_code=400, detail="Unknown member.")
        amount = data.amount if data.amount else abs(nets[debtor_id])
        if amount <= 0:
            raise HTTPException(status_code=400, detail="Amount must be positive.")
        currency = get_default_currency(db, x_user_id)
        entry_id = str(uuid.uuid4())
        cursor = db.cursor()
        cursor.execute(
            """INSERT INTO transactions
            (id, user_id, amount, description, category, is_split, split_amount, owed_by, created_at, currency, ledger_id)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            (entry_id, debtor_id, amount, "Settle up", "Settle up 💸", True, amount, names[creditor_id], datetime.now().isoformat(), currency, ledger_id),
        )
        db.commit()
        cursor = db.cursor(cursor_factory=RealDictCursor)
        cursor.execute("SELECT * FROM transactions WHERE id = %s", (entry_id,))
        return dict(cursor.fetchone())
    finally:
        db.close()

@app.delete("/api/ledgers/{ledger_id}/leave")
def leave_ledger(ledger_id: str, x_user_id: str = Header(...)):
    db = get_db()
    cursor = db.cursor()
    cursor.execute("DELETE FROM ledger_members WHERE ledger_id = %s AND user_id = %s", (ledger_id, x_user_id))
    cursor.execute("SELECT COUNT(*) FROM ledger_members WHERE ledger_id = %s", (ledger_id,))
    remaining = cursor.fetchone()[0]
    if remaining == 0:
        cursor.execute("DELETE FROM shared_ledgers WHERE id = %s", (ledger_id,))
    db.commit()
    db.close()
    return {"status": "success"}
