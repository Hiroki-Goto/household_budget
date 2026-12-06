from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from datetime import datetime
import csv
import hashlib
import io
import json
import shutil
import sqlite3
import uuid
import calendar
import webbrowser
import threading
import time
from datetime import date, timedelta

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DB_DIR = PROJECT_ROOT / "DB"
DB_PATH = DB_DIR / "finance.db"
BACKUP_PATH = DB_DIR / "finance_before_csv_schema.db"

HOST = "127.0.0.1"
PORT = 8000
MAX_CSV_BYTES = 10 * 1024 * 1024
MAX_IMPORT_ROWS = 10000

# Browser heartbeat: server exits after all app tabs have been closed.
HEARTBEAT_TIMEOUT_SECONDS = 45
last_browser_heartbeat = time.monotonic()
heartbeat_lock = threading.Lock()

# CSVの正式な列名・列順
CSV_FIELDS = [
    "date", "service", "description", "amount", "transaction_type",
    "purpose", "type", "category", "budget", "comment", "source",
]


# 費目マスターの初期データ。以後の分類はこのDBテーブルを参照する。
DEFAULT_CATEGORY_MASTER = [
    ("コンビニ", "消費", "変動費", 10, 1),
    ("自販機", "消費", "変動費", 20, 1),
    ("食材", "消費", "変動費", 30, 1),
    ("外食", "消費", "変動費", 40, 1),
    ("日用品", "消費", "変動費", 50, 1),
    ("交際費", "消費", "変動費", 60, 1),
    ("交通費", "消費", "変動費", 70, 1),
    ("酒", "消費", "変動費", 80, 1),
    ("衣服", "消費", "変動費", 90, 1),
    ("美容", "投資", "変動費", 100, 1),
    ("教育", "投資", "変動費", 110, 1),
    ("娯楽費", "浪費", "変動費", 120, 1),
    ("その他", "未設定", "変動費", 130, 1),
    ("除外", "未設定", "変動費", 140, 1),
    ("未分類", "未設定", "変動費", 150, 1),
    ("家賃", "消費", "固定費", 210, 1),
    ("水道", "消費", "固定費", 220, 1),
    ("ガス", "消費", "固定費", 230, 1),
    ("電気", "消費", "固定費", 240, 1),
    ("通信", "消費", "固定費", 250, 1),
    ("ジム", "投資", "固定費", 260, 1),
    ("貯金", "資産形成", "資産形成", 310, 1),
]

# プレビュー中のデータを一時保持。DBには「取り込み確定」まで保存しない。
pending_imports = {}


def row_fingerprint(row):
    """CSVの11項目が完全一致する取引を同一候補として判定する。"""
    normalized = [str(row.get(field, "") or "").strip() for field in CSV_FIELDS]
    payload = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def get_table_columns(connection, table_name):
    return [row["name"] for row in connection.execute(
        f"PRAGMA table_info({table_name})"
    ).fetchall()]


def create_transactions_table(connection, table_name="transactions"):
    connection.execute(f"""
        CREATE TABLE IF NOT EXISTS {table_name} (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            service TEXT NOT NULL,
            description TEXT NOT NULL,
            amount INTEGER NOT NULL,
            transaction_type TEXT NOT NULL,
            purpose TEXT NOT NULL DEFAULT '',
            type TEXT NOT NULL DEFAULT '',
            category TEXT NOT NULL DEFAULT '未分類',
            budget TEXT NOT NULL DEFAULT '通常',
            comment TEXT NOT NULL DEFAULT '',
            source TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            sample_key TEXT UNIQUE,
            import_key TEXT
        )
    """)


def migrate_old_transactions(connection):
    old_columns = get_table_columns(connection, "transactions")
    if set(CSV_FIELDS).issubset(old_columns):
        return

    if DB_PATH.exists() and not BACKUP_PATH.exists():
        shutil.copy2(DB_PATH, BACKUP_PATH)
        print(f"移行前バックアップを作成しました: {BACKUP_PATH}")

    print("旧transactionsテーブルをCSV標準仕様へ移行します。")
    connection.execute("DROP TABLE IF EXISTS transactions_new")
    create_transactions_table(connection, "transactions_new")

    rows = connection.execute("SELECT * FROM transactions").fetchall()
    for row in rows:
        old = dict(row)
        old_source = old.get("source") or "不明"
        amount = int(old.get("amount") or 0)

        mapped = {
            "date": old.get("transaction_date") or old.get("date") or "",
            "service": old.get("service") or old_source,
            "description": old.get("description") or "",
            "amount": amount,
            "transaction_type": old.get("transaction_type") or (
                "収入" if amount > 0 else "支出"
            ),
            "purpose": old.get("purpose") if old.get("purpose") is not None else old.get("genre_b", ""),
            "type": old.get("type") if old.get("type") is not None else old.get("genre", ""),
            "category": old.get("category") or "未分類",
            "budget": old.get("budget") or "通常",
            "comment": old.get("comment") if old.get("comment") is not None else old.get("note", ""),
            "source": old_source,
        }

        connection.execute("""
            INSERT INTO transactions_new (
                id, date, service, description, amount, transaction_type,
                purpose, type, category, budget, comment, source,
                created_at, updated_at, sample_key
            ) VALUES (
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                COALESCE(?, CURRENT_TIMESTAMP),
                COALESCE(?, CURRENT_TIMESTAMP), ?
            )
        """, (
            old.get("id"), mapped["date"], mapped["service"], mapped["description"],
            mapped["amount"], mapped["transaction_type"], mapped["purpose"],
            mapped["type"], mapped["category"], mapped["budget"], mapped["comment"],
            mapped["source"], old.get("created_at"), old.get("updated_at"),
            old.get("sample_key"),
        ))

    connection.execute("DROP TABLE transactions")
    connection.execute("ALTER TABLE transactions_new RENAME TO transactions")
    print(f"{len(rows)}件の既存データを移行しました。")


def ensure_import_key(connection):
    columns = get_table_columns(connection, "transactions")
    if "import_key" not in columns:
        connection.execute("ALTER TABLE transactions ADD COLUMN import_key TEXT")

    # 既存レコードにも照合キーを付与し、CSV再取り込み時の重複を防ぐ
    rows = connection.execute("""
        SELECT id, date, service, description, amount, transaction_type,
               purpose, type, category, budget, comment, source, import_key
        FROM transactions
    """).fetchall()

    for row in rows:
        if not row["import_key"]:
            data = dict(row)
            key = row_fingerprint(data)
            connection.execute(
                "UPDATE transactions SET import_key=? WHERE id=?",
                (key, row["id"])
            )

    connection.execute("""
        CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_import_key
        ON transactions(import_key)
    """)


def initialize_category_master(connection):
    """費目マスターを作成し、未登録の初期費目だけを追加する。"""
    connection.execute("""
        CREATE TABLE IF NOT EXISTS category_master (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL UNIQUE,
            purpose TEXT NOT NULL,
            type TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 999,
            is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    """)
    # Dashboard grouping and user-selected category color (safe additive migration).
    columns = {row[1] for row in connection.execute("PRAGMA table_info(category_master)").fetchall()}
    group_column_added = "dashboard_group" not in columns
    if group_column_added:
        connection.execute("ALTER TABLE category_master ADD COLUMN dashboard_group TEXT NOT NULL DEFAULT 'その他変動費'")
    if "color" not in columns:
        connection.execute("ALTER TABLE category_master ADD COLUMN color TEXT NOT NULL DEFAULT '#64748b'")

    initial_groups = {
        "コンビニ": "食費", "酒": "食費", "外食": "食費", "自販機": "食費", "食材": "食費",
        "娯楽費": "娯楽費",
        "日用品": "その他変動費", "交際費": "その他変動費", "交通費": "その他変動費",
        "衣服": "その他変動費", "美容": "その他変動費", "教育": "その他変動費",
        "その他": "その他変動費",
        "除外": "集計対象外", "未分類": "集計対象外",
        "家賃": "集計対象外", "水道": "集計対象外", "ガス": "集計対象外",
        "電気": "集計対象外", "通信": "集計対象外", "ジム": "集計対象外", "貯金": "集計対象外",
    }
    initial_colors = ["#247ba0", "#f3a712", "#d95d39", "#70c1b3", "#7768ae", "#4c956c", "#e07a5f", "#6c8ead", "#b56576", "#8a9a5b"]
    for category, purpose, expense_type, sort_order, is_active in DEFAULT_CATEGORY_MASTER:
        connection.execute("""
            INSERT OR IGNORE INTO category_master
                (category, purpose, type, sort_order, is_active)
            VALUES (?, ?, ?, ?, ?)
        """, (category, purpose, expense_type, sort_order, is_active))
    for idx, (category, purpose, expense_type, sort_order, is_active) in enumerate(DEFAULT_CATEGORY_MASTER):
        if group_column_added:
            connection.execute("UPDATE category_master SET dashboard_group=? WHERE category=?",
                (initial_groups.get(category, "その他変動費"), category))
        connection.execute("""UPDATE category_master SET color=CASE WHEN color IS NULL OR color='' OR color='#64748b' THEN ? ELSE color END WHERE category=?""",
            (initial_colors[idx % len(initial_colors)], category))

    # Categories added outside the built-in list (for example 未分類) also receive safe defaults.
    connection.execute("UPDATE category_master SET dashboard_group='集計対象外' WHERE category IN ('除外','未分類') AND dashboard_group='その他変動費'")


DEFAULT_INCOME_MASTER = [
    ("給与", 10, 1),
    ("還付金", 20, 1),
    ("配当金", 30, 1),
    ("その他収入", 40, 1),
]


def initialize_income_master(connection):
    connection.execute("""
        CREATE TABLE IF NOT EXISTS income_category_master (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL UNIQUE,
            sort_order INTEGER NOT NULL DEFAULT 999,
            is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    """)
    for category, sort_order, is_active in DEFAULT_INCOME_MASTER:
        connection.execute("""
            INSERT OR IGNORE INTO income_category_master (category, sort_order, is_active)
            VALUES (?, ?, ?)
        """, (category, sort_order, is_active))


def get_income_master():
    with sqlite3.connect(DB_PATH) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute("""
            SELECT id, category, sort_order, is_active
            FROM income_category_master
            WHERE is_active = 1 ORDER BY sort_order, id
        """).fetchall()
        return [dict(row) for row in rows]


def get_category_master():
    with sqlite3.connect(DB_PATH) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute("""
            SELECT id, category, purpose, type, sort_order, is_active, dashboard_group, color
            FROM category_master
            WHERE is_active = 1
            ORDER BY sort_order, id
        """).fetchall()
        return [dict(row) for row in rows]


def get_category_settings():
    with sqlite3.connect(DB_PATH) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute("""SELECT id, category, purpose, type, sort_order, is_active,
            dashboard_group, color FROM category_master ORDER BY sort_order, id""").fetchall()
        return [dict(row) for row in rows]


def save_category_setting(payload):
    category = str(payload.get("category") or "").strip()
    purpose = str(payload.get("purpose") or "消費").strip()
    expense_type = str(payload.get("type") or "変動費").strip()
    group = str(payload.get("dashboard_group") or "その他変動費").strip()
    color = str(payload.get("color") or "#64748b").strip()
    allowed_groups = {"食費", "娯楽費", "その他変動費", "集計対象外"}
    if not category or len(category) > 40:
        raise ValueError("費目名は1～40文字で入力してください。")
    if group not in allowed_groups:
        raise ValueError("集計グループの指定が正しくありません。")
    if not (len(color) == 7 and color.startswith("#") and all(c in "0123456789abcdefABCDEF" for c in color[1:])):
        raise ValueError("色は #RRGGBB 形式で指定してください。")
    with sqlite3.connect(DB_PATH) as connection:
        connection.row_factory = sqlite3.Row
        item_id = payload.get("id")
        if item_id:
            old = connection.execute("SELECT category FROM category_master WHERE id=?", (int(item_id),)).fetchone()
            if old is None:
                raise ValueError("更新対象の費目が見つかりません。")
            if old["category"] != category:
                connection.execute("UPDATE transactions SET category=? WHERE category=?", (category, old["category"]))
                connection.execute("UPDATE fixed_costs SET category=? WHERE category=?", (category, old["category"]))
            connection.execute("""UPDATE category_master SET category=?, purpose=?, type=?, dashboard_group=?, color=?,
                updated_at=CURRENT_TIMESTAMP WHERE id=?""", (category, purpose, expense_type, group, color, int(item_id)))
        else:
            max_order = connection.execute("SELECT COALESCE(MAX(sort_order),0)+10 FROM category_master").fetchone()[0]
            connection.execute("""INSERT INTO category_master
                (category,purpose,type,sort_order,is_active,dashboard_group,color)
                VALUES (?,?,?,?,1,?,?)""", (category,purpose,expense_type,max_order,group,color))
    return get_category_settings()


def delete_category_setting(payload):
    item_id = int(payload.get("id"))
    with sqlite3.connect(DB_PATH) as connection:
        row = connection.execute("SELECT category FROM category_master WHERE id=?", (item_id,)).fetchone()
        if row is None:
            raise ValueError("削除対象の費目が見つかりません。")
        used = connection.execute("SELECT COUNT(*) FROM transactions WHERE category=?", (row[0],)).fetchone()[0]
        fixed_used = connection.execute("SELECT COUNT(*) FROM fixed_costs WHERE category=?", (row[0],)).fetchone()[0]
        if used or fixed_used:
            raise ValueError(f"「{row[0]}」は取引データ{used}件・固定費設定{fixed_used}件で使用中のため削除できません。先に利用中の費目を変更してください。")
        connection.execute("DELETE FROM category_master WHERE id=?", (item_id,))
    return get_category_settings()


def get_category_mapping(connection, category):
    row = connection.execute("""
        SELECT purpose, type FROM category_master
        WHERE category = ? AND is_active = 1
    """, (category,)).fetchone()
    if row is None:
        raise ValueError(f"費目マスターに「{category}」がありません。")
    return row["purpose"], row["type"]



DEFAULT_SETTINGS = {"salary_day": 25, "adjust_holiday": 1}


def initialize_app_settings(connection):
    connection.execute("""
        CREATE TABLE IF NOT EXISTS app_settings (
            setting_key TEXT PRIMARY KEY,
            setting_value TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    """)
    for key, value in DEFAULT_SETTINGS.items():
        connection.execute("""
            INSERT OR IGNORE INTO app_settings (setting_key, setting_value)
            VALUES (?, ?)
        """, (key, str(value)))


def get_app_settings():
    with sqlite3.connect(DB_PATH) as connection:
        rows = connection.execute("SELECT setting_key, setting_value FROM app_settings").fetchall()
    values = {key: value for key, value in rows}
    return {"salary_day": int(values.get("salary_day", 25)),
            "adjust_holiday": bool(int(values.get("adjust_holiday", "1")))}


def save_app_settings(payload):
    salary_day = int(payload.get("salary_day", 25))
    adjust_holiday = payload.get("adjust_holiday", True)
    if salary_day < 1 or salary_day > 31:
        raise ValueError("給与日は1日から31日の範囲で指定してください。")
    if not isinstance(adjust_holiday, bool):
        raise ValueError("休日調整の設定値が正しくありません。")
    with sqlite3.connect(DB_PATH) as connection:
        connection.execute("UPDATE app_settings SET setting_value=?, updated_at=CURRENT_TIMESTAMP WHERE setting_key='salary_day'", (str(salary_day),))
        connection.execute("UPDATE app_settings SET setting_value=?, updated_at=CURRENT_TIMESTAMP WHERE setting_key='adjust_holiday'", ("1" if adjust_holiday else "0",))
        connection.commit()
    return get_app_settings()



def _nth_weekday(year, month, weekday, n):
    first = datetime(year, month, 1).weekday()
    return 1 + (weekday - first) % 7 + (n - 1) * 7


def _vernal_equinox_day(year):
    return int(20.8431 + 0.242194 * (year - 1980) - int((year - 1980) / 4))


def _autumnal_equinox_day(year):
    return int(23.2488 + 0.242194 * (year - 1980) - int((year - 1980) / 4))


def japanese_holidays(year):
    """日本の国民の祝日・振替休日（1980～2099年を主な対象とする）。"""
    holidays = set()
    if year < 1948:
        return holidays
    fixed = {
        1: [1], 2: [11], 4: [29], 5: [3, 4, 5], 8: [11], 11: [3, 23]
    }
    for month, days in fixed.items():
        for day in days:
            if month == 8 and year < 2016:
                continue
            if month == 2 and year < 1967:
                continue
            if month == 11 and day == 23 and year < 1948:
                continue
            if month == 4 and day == 29 and year < 2007:
                pass
            holidays.add(datetime(year, month, day).date())
    # 祝日制度の改正に伴う名称・日付変更
    if year >= 1989:
        holidays.add(datetime(year, 1, 15).date()) if year <= 1999 else None
    if year >= 2000:
        holidays.add(datetime(year, 1, _nth_weekday(year, 1, 0, 2)).date())
    if year <= 1999 and year >= 1967:
        holidays.add(datetime(year, 10, 10).date())
    elif year >= 2000:
        holidays.add(datetime(year, 10, _nth_weekday(year, 10, 0, 2)).date())
    if year >= 2003:
        holidays.add(datetime(year, 7, _nth_weekday(year, 7, 0, 3)).date())
    elif year >= 1996:
        holidays.add(datetime(year, 7, 20).date())
    if year >= 2016:
        holidays.add(datetime(year, 8, 11).date())
    if year >= 2003:
        holidays.add(datetime(year, 9, _nth_weekday(year, 9, 0, 3)).date())
    if year >= 1996:
        holidays.add(datetime(year, 5, 4).date())
    if year >= 1948:
        holidays.add(datetime(year, 3, _vernal_equinox_day(year)).date())
        holidays.add(datetime(year, 9, _autumnal_equinox_day(year)).date())
    # 天皇誕生日の変遷
    if 1948 <= year <= 1988:
        holidays.add(datetime(year, 4, 29).date())
    elif 1989 <= year <= 2018:
        holidays.add(datetime(year, 12, 23).date())
    elif year >= 2020:
        holidays.add(datetime(year, 2, 23).date())
    # 2020・2021年の特例移動
    if year == 2020:
        holidays.discard(datetime(year, 7, 20).date())
        holidays.discard(datetime(year, 10, 12).date())
        holidays.update({datetime(2020, 7, 23).date(), datetime(2020, 7, 24).date(), datetime(2020, 8, 10).date()})
    if year == 2021:
        holidays.discard(datetime(year, 7, 19).date())
        holidays.discard(datetime(year, 8, 11).date())
        holidays.discard(datetime(year, 10, 11).date())
        holidays.update({datetime(2021, 7, 22).date(), datetime(2021, 7, 23).date(), datetime(2021, 8, 8).date()})
    # 振替休日（祝日法改正後の規則）
    base = set(holidays)
    for day in sorted(base):
        if day.weekday() == 6:
            substitute = day + timedelta(days=1)
            while substitute in holidays:
                substitute += timedelta(days=1)
            holidays.add(substitute)
    # 国民の休日：祝日に挟まれた平日（1985年以降）
    if year >= 1986:
        d = datetime(year, 1, 2).date()
        end = datetime(year, 12, 30).date()
        while d <= end:
            if d not in holidays and d.weekday() < 5 and (d - timedelta(days=1)) in holidays and (d + timedelta(days=1)) in holidays:
                holidays.add(d)
            d += timedelta(days=1)
    return holidays


def is_japanese_business_day(day):
    return day.weekday() < 5 and day not in japanese_holidays(day.year)


def actual_payday(year, month, salary_day, adjust_holiday=True):
    last_day = calendar.monthrange(year, month)[1]
    candidate = datetime(year, month, min(salary_day, last_day)).date()
    if adjust_holiday:
        while not is_japanese_business_day(candidate):
            candidate -= timedelta(days=1)
    return candidate


def calculate_pay_period(year, month, salary_day, adjust_holiday=True):
    start = actual_payday(year, month, salary_day, adjust_holiday)
    if month == 12:
        next_year, next_month = year + 1, 1
    else:
        next_year, next_month = year, month + 1
    next_start = actual_payday(next_year, next_month, salary_day, adjust_holiday)
    return {"label": f"{year}年{month}月度", "start_date": start.isoformat(),
            "end_date": (next_start - timedelta(days=1)).isoformat(),
            "next_payday": next_start.isoformat()}


def initialize_fixed_costs(connection):
    connection.execute("""
        CREATE TABLE IF NOT EXISTS fixed_costs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            description TEXT NOT NULL,
            amount INTEGER NOT NULL CHECK (amount > 0),
            category TEXT NOT NULL,
            due_day INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 31),
            holiday_adjust TEXT NOT NULL DEFAULT 'none' CHECK (holiday_adjust IN ('none','before','after')),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    """)


def get_fixed_costs():
    with sqlite3.connect(DB_PATH) as connection:
        connection.row_factory = sqlite3.Row
        return [dict(row) for row in connection.execute(
            "SELECT id, description, amount, category, due_day, holiday_adjust FROM fixed_costs ORDER BY due_day, id"
        ).fetchall()]


def save_fixed_cost(payload):
    description = str(payload.get("description") or "").strip()
    category = str(payload.get("category") or "").strip()
    holiday_adjust = str(payload.get("holiday_adjust") or "none")
    try:
        amount = int(str(payload.get("amount") or "").replace(",", ""))
        due_day = int(payload.get("due_day"))
    except (ValueError, TypeError):
        raise ValueError("金額と登録日は数値で入力してください。")
    if not description or len(description) > 100:
        raise ValueError("内容は1～100文字で入力してください。")
    if amount < 1:
        raise ValueError("金額は1円以上で入力してください。")
    if due_day < 1 or due_day > 31:
        raise ValueError("登録日は1日から31日の範囲で指定してください。")
    if holiday_adjust not in ("none", "before", "after"):
        raise ValueError("土日祝日の調整方法が正しくありません。")
    with sqlite3.connect(DB_PATH) as connection:
        category_row = connection.execute(
            "SELECT category FROM category_master WHERE category=? AND is_active=1", (category,)
        ).fetchone()
        if category_row is None:
            raise ValueError("選択した費目が見つかりません。")
        item_id = payload.get("id")
        values = (description, amount, category, due_day, holiday_adjust)
        if item_id:
            cursor = connection.execute("""UPDATE fixed_costs SET description=?, amount=?, category=?, due_day=?,
                holiday_adjust=?, updated_at=CURRENT_TIMESTAMP WHERE id=?""", (*values, int(item_id)))
            if cursor.rowcount == 0:
                raise ValueError("更新対象の固定費が見つかりません。")
        else:
            connection.execute("""INSERT INTO fixed_costs (description, amount, category, due_day, holiday_adjust)
                VALUES (?, ?, ?, ?, ?)""", values)
    return get_fixed_costs()


def delete_fixed_cost(payload):
    item_id = int(payload.get("id"))
    with sqlite3.connect(DB_PATH) as connection:
        cursor = connection.execute("DELETE FROM fixed_costs WHERE id=?", (item_id,))
        if cursor.rowcount == 0:
            raise ValueError("削除対象の固定費が見つかりません。")
    return get_fixed_costs()


def fixed_cost_due_date(cost, period):
    start = date.fromisoformat(period["start_date"])
    end = date.fromisoformat(period["end_date"])
    cursor = date(start.year, start.month, 1) - timedelta(days=1)
    year, month = cursor.year, cursor.month
    while (year, month) <= (end.year, end.month):
        nominal = date(year, month, min(int(cost["due_day"]), calendar.monthrange(year, month)[1]))
        adjusted = nominal
        direction = -1 if cost["holiday_adjust"] == "before" else 1
        if cost["holiday_adjust"] != "none":
            while not is_japanese_business_day(adjusted):
                adjusted += timedelta(days=direction)
        if start <= adjusted <= end:
            return adjusted.isoformat()
        if month == 12:
            year, month = year + 1, 1
        else:
            month += 1
    return None


def get_fixed_cost_status(month):
    try:
        year, month_number = map(int, month.split("-"))
        if len(month) != 7 or not 1 <= month_number <= 12:
            raise ValueError()
    except (ValueError, TypeError):
        raise ValueError("年月は YYYY-MM 形式で指定してください。")
    settings = get_app_settings()
    period = calculate_pay_period(year, month_number, settings["salary_day"], settings["adjust_holiday"])
    costs = get_fixed_costs()
    with sqlite3.connect(DB_PATH) as connection:
        for cost in costs:
            cost["date"] = fixed_cost_due_date(cost, period)
            key = f"fixed-cost:{cost['id']}:{month}"
            cost["registered"] = connection.execute(
                "SELECT 1 FROM transactions WHERE import_key=?", (key,)
            ).fetchone() is not None
    return {"period": period, "fixed_costs": costs}


def register_fixed_costs(month):
    status = get_fixed_cost_status(month)
    inserted = 0
    with sqlite3.connect(DB_PATH) as connection:
        for cost in status["fixed_costs"]:
            if cost["registered"]:
                continue
            if not cost["date"]:
                continue
            mapping = connection.execute("""SELECT purpose, type FROM category_master
                WHERE category=? AND is_active=1""", (cost["category"],)).fetchone()
            if mapping is None:
                continue
            key = f"fixed-cost:{cost['id']}:{month}"
            cursor = connection.execute("""INSERT OR IGNORE INTO transactions (
                date, service, description, amount, transaction_type, purpose, type, category,
                budget, comment, source, import_key
            ) VALUES (?, '口座引き落とし', ?, ?, '支出', ?, ?, ?, '通常', '', '固定費', ?)""", (
                cost["date"], cost["description"], -int(cost["amount"]), mapping[0], mapping[1],
                cost["category"], key,
            ))
            inserted += cursor.rowcount
    return inserted


def initialize_database():
    DB_DIR.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DB_PATH) as connection:
        connection.row_factory = sqlite3.Row
        exists = connection.execute("""
            SELECT name FROM sqlite_master
            WHERE type='table' AND name='transactions'
        """).fetchone()

        if exists is None:
            create_transactions_table(connection)
            print("transactionsテーブルを新規作成しました。")
        else:
            migrate_old_transactions(connection)

        initialize_category_master(connection)
        initialize_income_master(connection)
        initialize_app_settings(connection)
        initialize_fixed_costs(connection)
        ensure_import_key(connection)

        # 既存の初期テストデータがある場合は増やさない
        connection.execute("""
            INSERT OR IGNORE INTO transactions (
                date, service, description, amount, transaction_type,
                purpose, type, category, budget, comment, source, sample_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            "2026-11-15", "テスト", "SQLite動作確認用の支出", -500,
            "支出", "消費", "変動費", "食材", "通常",
            "Pythonから初回登録したテストデータ", "テスト",
            "initial-sample-transaction",
        ))
        ensure_import_key(connection)
        connection.commit()

    print(f"SQLiteデータベースを確認しました: {DB_PATH}")
    print("CSV標準列: " + ", ".join(CSV_FIELDS))
    print("CSVインポートAPI: 利用可能")


def get_transactions():
    with sqlite3.connect(DB_PATH) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute("""
            SELECT id, date, service, description, amount, transaction_type,
                   purpose, type, category, budget, comment, source
            FROM transactions
            ORDER BY date DESC, id DESC
        """).fetchall()
        return [dict(row) for row in rows]


def parse_csv_text(filename, csv_text):
    """CSVを検証し、標準11項目の辞書リストにする。"""
    if not isinstance(csv_text, str) or not csv_text.strip():
        raise ValueError("CSVファイルが空です。")

    # UTF-8 BOMは先頭で除去。export_csv.jsのUTF-8 CSVに対応。
    csv_text = csv_text.lstrip("\ufeff")
    reader = csv.DictReader(io.StringIO(csv_text, newline=""))

    headers = reader.fieldnames or []
    if headers != CSV_FIELDS:
        if set(headers) == set(CSV_FIELDS) and len(headers) == len(CSV_FIELDS):
            raise ValueError("CSVの列順が標準仕様と異なります。export_csv.jsから出力したCSVを選択してください。")
        missing = [field for field in CSV_FIELDS if field not in headers]
        extra = [field for field in headers if field not in CSV_FIELDS]
        details = []
        if missing:
            details.append("不足: " + ", ".join(missing))
        if extra:
            details.append("想定外: " + ", ".join(extra))
        raise ValueError("CSVの列構成が標準仕様と一致しません。" + (" (" + " / ".join(details) + ")" if details else ""))

    records = []
    for line_number, raw in enumerate(reader, start=2):
        if not raw or all(value is None or not str(value).strip() for value in raw.values()):
            continue
        if None in raw:
            raise ValueError(f"{line_number}行目の列数が多すぎます。")

        item = {field: (raw.get(field) or "").strip() for field in CSV_FIELDS}

        try:
            datetime.strptime(item["date"], "%Y-%m-%d")
        except ValueError:
            raise ValueError(f"{line_number}行目の日付「{item['date']}」が YYYY-MM-DD 形式ではありません。")

        try:
            # CSVの金額は整数（円）を想定。カンマ付きも受け入れる。
            item["amount"] = int(item["amount"].replace(",", ""))
        except (ValueError, AttributeError):
            raise ValueError(f"{line_number}行目の金額が整数ではありません。")

        for required in ("service", "description", "transaction_type", "source"):
            if not item[required]:
                raise ValueError(f"{line_number}行目の {required} が空欄です。")

        if item["transaction_type"] not in ("支出", "収入", "資金移動"):
            raise ValueError(f"{line_number}行目の取引区分「{item['transaction_type']}」が不正です。")

        if not item["purpose"]:
            item["purpose"] = ""
        if not item["type"]:
            item["type"] = ""
        if not item["category"]:
            item["category"] = "未分類"
        if not item["budget"]:
            item["budget"] = "通常"

        records.append(item)
        if len(records) > MAX_IMPORT_ROWS:
            raise ValueError(f"一度に取り込めるCSVは{MAX_IMPORT_ROWS}行までです。")

    if not records:
        raise ValueError("CSVに取り込み対象のデータ行がありません。")
    return records


def preview_csv(records):
    """DB内・ファイル内の重複を判定する。"""
    with sqlite3.connect(DB_PATH) as connection:
        existing = {
            row[0] for row in connection.execute(
                "SELECT import_key FROM transactions WHERE import_key IS NOT NULL"
            ).fetchall()
        }

    seen = set(existing)
    preview_rows = []
    duplicate_count = 0

    for item in records:
        key = row_fingerprint(item)
        duplicate = key in seen
        if duplicate:
            duplicate_count += 1
        else:
            seen.add(key)
        preview_rows.append({**item, "is_duplicate": duplicate})

    return preview_rows, duplicate_count


def commit_import(records):
    """重複を除外し、全件を1トランザクションでDBに登録する。"""
    inserted = 0
    skipped = 0
    with sqlite3.connect(DB_PATH) as connection:
        connection.execute("BEGIN")
        for item in records:
            key = row_fingerprint(item)
            cursor = connection.execute("""
                INSERT OR IGNORE INTO transactions (
                    date, service, description, amount, transaction_type,
                    purpose, type, category, budget, comment, source, import_key
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                item["date"], item["service"], item["description"], item["amount"],
                item["transaction_type"], item["purpose"], item["type"],
                item["category"], item["budget"], item["comment"], item["source"], key,
            ))
            if cursor.rowcount == 1:
                inserted += 1
            else:
                skipped += 1
        connection.commit()
    return inserted, skipped


class AppHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(PROJECT_ROOT), **kwargs)

    def send_json(self, status_code, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_CSV_BYTES + 1024 * 1024:
            raise ValueError("送信データが空か、サイズ上限（10MB）を超えています。")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        path = self.path.split("?", 1)[0]

        if path == "/api/heartbeat":
            with heartbeat_lock:
                global last_browser_heartbeat
                last_browser_heartbeat = time.monotonic()
            self.send_json(200, {"ok": True})
            return

        if path == "/api/health":
            self.send_json(200, {"ok": True, "message": "Pythonとの通信に成功しました！"})
            return

        if path == "/api/category-settings":
            try:
                self.send_json(200, {"ok": True, "categories": get_category_settings()})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/category-master":
            try:
                categories = get_category_master()
                self.send_json(200, {"ok": True, "count": len(categories), "categories": categories})
            except sqlite3.Error as error:
                print(f"費目マスター取得時のSQLiteエラー: {error}")
                self.send_json(500, {"ok": False, "message": "費目マスターを取得できませんでした。"})
            return

        if path == "/api/income-master":
            try:
                categories = get_income_master()
                self.send_json(200, {"ok": True, "count": len(categories), "categories": categories})
            except sqlite3.Error as error:
                print(f"収入分類マスター取得時のSQLiteエラー: {error}")
                self.send_json(500, {"ok": False, "message": "収入分類マスターを取得できませんでした。"})
            return

        if path == "/api/settings":
            try:
                self.send_json(200, {"ok": True, "settings": get_app_settings()})
            except (sqlite3.Error, ValueError) as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/fixed-costs":
            try:
                self.send_json(200, {"ok": True, "fixed_costs": get_fixed_costs()})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/fixed-costs/status":
            try:
                query = self.path.split("?", 1)[1] if "?" in self.path else ""
                params = dict(part.split("=", 1) for part in query.split("&") if "=" in part)
                self.send_json(200, {"ok": True, **get_fixed_cost_status(params.get("month", ""))})
            except (ValueError, TypeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/pay-period":
            try:
                query = self.path.split("?", 1)[1] if "?" in self.path else ""
                params = dict(part.split("=", 1) for part in query.split("&") if "=" in part)
                year, month = map(int, params.get("month", datetime.now().strftime("%Y-%m")).split("-"))
                settings = get_app_settings()
                period = calculate_pay_period(year, month, settings["salary_day"], settings["adjust_holiday"])
                self.send_json(200, {"ok": True, "settings": settings, "period": period})
            except (ValueError, TypeError) as error:
                self.send_json(400, {"ok": False, "message": f"年月の指定が正しくありません: {error}"})
            return

        if path == "/api/transactions":
            try:
                items = get_transactions()
                self.send_json(200, {"ok": True, "count": len(items), "transactions": items})
            except sqlite3.Error as error:
                print(f"SQLiteエラー: {error}")
                self.send_json(500, {"ok": False, "message": "データベースから取引を取得できませんでした。"})
            return

        if path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self):
        path = self.path.split("?", 1)[0]

        if path == "/api/heartbeat":
            with heartbeat_lock:
                global last_browser_heartbeat
                last_browser_heartbeat = time.monotonic()
            self.send_json(200, {"ok": True})
            return

        if path == "/api/category-settings/save":
            try:
                payload = self.read_json_body()
                categories = save_category_setting(payload)
                self.send_json(200, {"ok": True, "message": "費目を保存しました。", "categories": categories})
            except (ValueError, TypeError, sqlite3.IntegrityError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error) if not isinstance(error, sqlite3.IntegrityError) else "同じ費目名が既に登録されています。"})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/category-settings/delete":
            try:
                payload = self.read_json_body()
                categories = delete_category_setting(payload)
                self.send_json(200, {"ok": True, "message": "費目を削除しました。", "categories": categories})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/settings":
            try:
                payload = self.read_json_body()
                settings = save_app_settings(payload)
                self.send_json(200, {"ok": True, "message": "設定を保存しました。", "settings": settings})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": "設定の保存に失敗しました。"})
            return

        if path == "/api/fixed-costs/save":
            try:
                payload = self.read_json_body()
                self.send_json(200, {"ok": True, "message": "固定費を保存しました。", "fixed_costs": save_fixed_cost(payload)})
            except (ValueError, TypeError, sqlite3.IntegrityError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/fixed-costs/delete":
            try:
                payload = self.read_json_body()
                self.send_json(200, {"ok": True, "message": "固定費を削除しました。", "fixed_costs": delete_fixed_cost(payload)})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": str(error)})
            return

        if path == "/api/fixed-costs/register":
            try:
                payload = self.read_json_body()
                month = str(payload.get("month") or "")
                inserted = register_fixed_costs(month)
                status = get_fixed_cost_status(month)
                self.send_json(200, {"ok": True, "inserted": inserted, "message": f"{inserted}件の固定費を取引に登録しました。", **status})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                self.send_json(500, {"ok": False, "message": "固定費の登録に失敗しました。"})
            return

        if path == "/api/import/preview":
            try:
                payload = self.read_json_body()
                filename = str(payload.get("filename") or "CSVファイル")
                csv_text = payload.get("csv_text", "")
                if len(csv_text.encode("utf-8")) > MAX_CSV_BYTES:
                    raise ValueError("CSVファイルのサイズ上限（10MB）を超えています。")

                records = parse_csv_text(filename, csv_text)
                preview_rows, duplicate_count = preview_csv(records)
                token = str(uuid.uuid4())
                pending_imports[token] = records

                self.send_json(200, {
                    "ok": True,
                    "token": token,
                    "filename": filename,
                    "count": len(records),
                    "duplicate_count": duplicate_count,
                    "new_count": len(records) - duplicate_count,
                    "records": preview_rows,
                })
            except (ValueError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except Exception as error:
                print(f"CSVプレビューエラー: {error}")
                self.send_json(500, {"ok": False, "message": "CSVの確認中にエラーが発生しました。"})
            return

        if path == "/api/import/commit":
            try:
                payload = self.read_json_body()
                token = str(payload.get("token") or "")
                records = pending_imports.pop(token, None)
                if records is None:
                    raise ValueError("取り込み確認データが見つかりません。CSVをもう一度選択してください。")

                inserted, skipped = commit_import(records)
                self.send_json(200, {
                    "ok": True,
                    "inserted": inserted,
                    "skipped": skipped,
                    "message": f"{inserted}件を登録し、{skipped}件の重複をスキップしました。",
                })
            except (ValueError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                print(f"CSV登録時のSQLiteエラー: {error}")
                self.send_json(500, {"ok": False, "message": "DBへの登録に失敗しました。"})
            return

        if path == "/api/transactions/create":
            try:
                payload = self.read_json_body()
                values = {
                    "date": str(payload.get("date") or "").strip(),
                    "service": str(payload.get("service") or "").strip(),
                    "description": str(payload.get("description") or "").strip(),
                    "transaction_type": str(payload.get("transaction_type") or "").strip(),
                    "category": str(payload.get("category") or "").strip(),
                    "budget": str(payload.get("budget") or "通常").strip(),
                    "comment": str(payload.get("comment") or "").strip(),
                    "amount": payload.get("amount"),
                }
                try:
                    datetime.strptime(values["date"], "%Y-%m-%d")
                except ValueError:
                    raise ValueError("日付は YYYY-MM-DD 形式で入力してください。")
                try:
                    amount = abs(int(str(values["amount"]).replace(",", "")))
                except (ValueError, TypeError):
                    raise ValueError("金額は1円以上の整数で入力してください。")
                if amount <= 0:
                    raise ValueError("金額は1円以上で入力してください。")
                if not values["service"]:
                    raise ValueError("サービス・口座を入力してください。")
                if values["transaction_type"] not in ("支出", "収入"):
                    raise ValueError("手動登録では現在「支出」または「収入」を選択してください。資金移動の手動登録は次の段階で追加します。")
                if not values["category"]:
                    raise ValueError("分類を選択してください。")

                with sqlite3.connect(DB_PATH) as connection:
                    connection.row_factory = sqlite3.Row
                    if values["transaction_type"] == "支出":
                        purpose, expense_type = get_category_mapping(connection, values["category"])
                        signed_amount = -amount
                    else:
                        found = connection.execute(
                            "SELECT category FROM income_category_master WHERE category=? AND is_active=1",
                            (values["category"],)
                        ).fetchone()
                        if found is None:
                            raise ValueError(f"収入分類マスターに「{values['category']}」がありません。")
                        purpose, expense_type = "", ""
                        signed_amount = amount

                    item = {
                        "date": values["date"], "service": values["service"],
                        "description": values["description"], "amount": signed_amount,
                        "transaction_type": values["transaction_type"], "purpose": purpose,
                        "type": expense_type, "category": values["category"],
                        "budget": values["budget"] or "通常", "comment": values["comment"],
                        "source": "手動登録",
                    }
                    key = row_fingerprint(item)
                    connection.execute("""
                        INSERT INTO transactions (
                            date, service, description, amount, transaction_type,
                            purpose, type, category, budget, comment, source, import_key
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """, (
                        item["date"], item["service"], item["description"], item["amount"],
                        item["transaction_type"], item["purpose"], item["type"], item["category"],
                        item["budget"], item["comment"], item["source"], key,
                    ))
                    connection.commit()
                self.send_json(200, {"ok": True, "message": "取引を登録しました。"})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                print(f"手動登録時のSQLiteエラー: {error}")
                self.send_json(500, {"ok": False, "message": "取引の登録に失敗しました。"})
            return

        if path == "/api/transactions/update":
            try:
                payload = self.read_json_body()
                transaction_id = int(payload.get("id"))
                editable_fields = (
                    "date", "service", "description", "amount",
                    "transaction_type", "purpose", "type",
                    "category", "budget", "comment",
                )
                values = {field: payload.get(field, "") for field in editable_fields}

                try:
                    datetime.strptime(str(values["date"]), "%Y-%m-%d")
                except ValueError:
                    raise ValueError("日付は YYYY-MM-DD 形式で入力してください。")

                try:
                    values["amount"] = int(str(values["amount"]).replace(",", ""))
                except (ValueError, TypeError):
                    raise ValueError("金額は整数で入力してください。")

                for field in ("service", "description", "transaction_type"):
                    values[field] = str(values[field] or "").strip()
                if not values["service"]:
                    raise ValueError("サービス・口座は必須です。")
                if not values["transaction_type"]:
                    raise ValueError("取引区分は必須です。")

                if values["transaction_type"] not in ("支出", "収入", "資金移動"):
                    raise ValueError("取引区分は「支出」「収入」「資金移動」から選択してください。")

                for field in ("category", "budget", "comment"):
                    values[field] = str(values[field] or "").strip()
                if not values["category"]:
                    values["category"] = "未分類"
                if not values["budget"]:
                    values["budget"] = "通常"

                with sqlite3.connect(DB_PATH) as connection:
                    connection.row_factory = sqlite3.Row
                    # 支出は費目マスター、収入は収入分類マスターを参照する。
                    if values["transaction_type"] == "支出":
                        values["purpose"], values["type"] = get_category_mapping(connection, values["category"])
                    elif values["transaction_type"] == "収入":
                        found = connection.execute(
                            "SELECT category FROM income_category_master WHERE category=? AND is_active=1",
                            (values["category"],)
                        ).fetchone()
                        if found is None:
                            raise ValueError(f"収入分類マスターに「{values['category']}」がありません。")
                        values["purpose"], values["type"] = "", ""
                    else:
                        values["purpose"], values["type"] = "", ""

                    connection.row_factory = sqlite3.Row
                    existing = connection.execute(
                        "SELECT source FROM transactions WHERE id=?", (transaction_id,)
                    ).fetchone()
                    if existing is None:
                        raise ValueError("対象の取引が見つかりません。再読み込みしてください。")

                    # CSV重複判定キーも編集後の内容に更新する。
                    fingerprint_data = dict(values)
                    fingerprint_data["source"] = existing["source"]
                    new_key = row_fingerprint(fingerprint_data)

                    try:
                        connection.execute("""
                            UPDATE transactions
                            SET date=?, service=?, description=?, amount=?,
                                transaction_type=?, purpose=?, type=?, category=?,
                                budget=?, comment=?, import_key=?,
                                updated_at=CURRENT_TIMESTAMP
                            WHERE id=?
                        """, (
                            values["date"], values["service"], values["description"],
                            values["amount"], values["transaction_type"], values["purpose"],
                            values["type"], values["category"], values["budget"],
                            values["comment"], new_key, transaction_id,
                        ))
                    except sqlite3.IntegrityError:
                        raise ValueError("編集後の内容が別の取引と完全に一致するため保存できません。内容を確認してください。")

                    connection.commit()

                self.send_json(200, {"ok": True, "message": "変更を保存しました。"})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                print(f"取引更新時のSQLiteエラー: {error}")
                self.send_json(500, {"ok": False, "message": "DBの更新に失敗しました。"})
            return

        if path == "/api/transactions/delete":
            try:
                payload = self.read_json_body()
                transaction_id = int(payload.get("id"))
                with sqlite3.connect(DB_PATH) as connection:
                    cursor = connection.execute(
                        "DELETE FROM transactions WHERE id=?", (transaction_id,)
                    )
                    connection.commit()
                if cursor.rowcount == 0:
                    raise ValueError("対象の取引が見つかりません。再読み込みしてください。")
                self.send_json(200, {"ok": True, "message": "取引を削除しました。"})
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                self.send_json(400, {"ok": False, "message": str(error)})
            except sqlite3.Error as error:
                print(f"取引削除時のSQLiteエラー: {error}")
                self.send_json(500, {"ok": False, "message": "DBの削除に失敗しました。"})
            return

        self.send_json(404, {"ok": False, "message": "APIが見つかりません。"})

    def log_message(self, format, *args):
        print(f"[{self.log_date_time_string()}] {format % args}")


if __name__ == "__main__":
    initialize_database()
    server = ThreadingHTTPServer((HOST, PORT), AppHandler)
    print("家計簿アプリのローカルサーバーを起動しました。")
    print(f"ブラウザで http://{HOST}:{PORT}/ を開いてください。")
    print("ブラウザを閉じると、約45秒後にサーバーも自動終了します。")
    # 既定のブラウザを1回だけ起動
    webbrowser.open(f"http://{HOST}:{PORT}/")

    def monitor_browser():
        while True:
            time.sleep(5)
            with heartbeat_lock:
                elapsed = time.monotonic() - last_browser_heartbeat
            if elapsed >= HEARTBEAT_TIMEOUT_SECONDS:
                print("ブラウザからの応答が途絶えたため、サーバーを終了します。")
                server.shutdown()
                return

    threading.Thread(target=monitor_browser, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nサーバーを終了します。")
    finally:
        server.server_close()
