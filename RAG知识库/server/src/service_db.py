"""应用数据：知识库列表、客服实例（bots）、问答库(FAQ)、客服设置、对话记录、客户留言。

都存在 data/service.db（SQLite，Python 自带，不用额外装数据库）。
表结构变更写在 MIGRATIONS 里，按 PRAGMA user_version 逐个执行，老数据库启动时自动升级。
每个客服实例（bot）有自己的设置、问答库、对话记录和留言；原来的数据都归到默认客服 default。
"""
import json
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager

import config

DB_PATH = config.DATA_DIR / "service.db"
DEFAULT_BOT = "default"

SCHEMA = """
CREATE TABLE IF NOT EXISTS faq (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    question TEXT NOT NULL,                -- 标准问题
    similar  TEXT NOT NULL DEFAULT '[]',   -- 相似问法（JSON 数组）
    answer   TEXT NOT NULL,                -- 标准答案
    enabled  INTEGER NOT NULL DEFAULT 1,
    hits     INTEGER NOT NULL DEFAULT 0,   -- 被命中次数
    created  REAL NOT NULL,
    updated  REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session     TEXT,
    question    TEXT NOT NULL,
    query       TEXT,                      -- 追问改写后的问题
    answer      TEXT NOT NULL DEFAULT '',
    kind        TEXT NOT NULL,             -- faq 问答库命中 / kb 知识库回答 / none 没答上 / error 出错
    faq_id      INTEGER,
    score       REAL,
    sources     TEXT NOT NULL DEFAULT '[]',
    feedback    INTEGER,                   -- 1 有用 / -1 没用
    duration_ms INTEGER,
    created     REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_created ON logs(created);
CREATE TABLE IF NOT EXISTS leads (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    session  TEXT,
    name     TEXT,
    contact  TEXT NOT NULL,
    message  TEXT,
    question TEXT,                         -- 留言前客户最后问的问题
    status   TEXT NOT NULL DEFAULT 'new',  -- new 待处理 / done 已处理
    created  REAL NOT NULL
);
"""

# 第 i 个脚本把数据库从版本 i 升到 i+1（版本号存在 PRAGMA user_version）。只能往后追加，不要改已有的
MIGRATIONS = [
    # v1：多知识库、多客服实例
    """
    CREATE TABLE kb (
        id          TEXT PRIMARY KEY,            -- default 或 8 位随机 id（也用在集合名、目录名里）
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created     REAL NOT NULL
    );
    CREATE TABLE bots (
        id      TEXT PRIMARY KEY,                -- default 或 8 位随机 id（客户页面 /kefu?bot=<id>）
        name    TEXT NOT NULL,                   -- 后台里显示的名称（客户看到的名称在设置里）
        created REAL NOT NULL
    );
    CREATE TABLE bot_settings (bot TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (bot, key));
    INSERT INTO bot_settings (bot, key, value) SELECT 'default', key, value FROM settings;
    ALTER TABLE faq ADD COLUMN bot TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE logs ADD COLUMN bot TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE leads ADD COLUMN bot TEXT NOT NULL DEFAULT 'default';
    CREATE INDEX faq_bot ON faq(bot);
    CREATE INDEX logs_bot ON logs(bot, id);
    CREATE INDEX leads_bot ON leads(bot, id);
    """,
]

DEFAULT_SETTINGS = {
    "name": "智能客服",
    "company": "",
    "welcome": "您好，我是智能客服，请问有什么可以帮您？",
    "fallback": "抱歉，这个问题我暂时还回答不了。您可以留下联系方式，人工客服会尽快联系您。",
    "persona": "语气亲切、礼貌、简洁，像真人客服一样说话；先直接回答，再补充必要的细节。",
    "quick_questions": [],      # 客服页面上的快捷问题；为空时自动用问答库里最常被问的
    "use_kb": True,             # 问答库没命中时，用知识库文档 + 大模型回答
    "kb": config.DEFAULT_KB,    # 用哪个知识库回答
    "handoff": True,            # 答不上时让客户留下联系方式
    # BGE-M3 实测：同义问法（"纸卡住了" vs "打印机卡纸了怎么办"）约 0.85~0.93，
    # 相关但不同的问题（"退款要多久到账" vs "怎么申请退货"）约 0.7~0.79，无关的 0.5~0.65
    "faq_threshold": 0.82,      # 相似度 >= 它直接回复问答库的标准答案
    "suggest_threshold": 0.7,   # 答不上时，相似度 >= 它的问题作为"您是不是想问"
}

_init_lock = threading.Lock()
_ready = False
faq_version = 0  # 问答库每次改动 +1，faq_match 据此重建匹配索引


@contextmanager
def connect():
    global _ready
    if not _ready:
        with _init_lock:  # 同一进程的多个线程只初始化一次；多个进程之间靠 _init_db 里的写锁
            if not _ready:
                _init_db()
                _ready = True
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        with conn:  # 正常结束自动提交，出错回滚
            yield conn
    finally:
        conn.close()


def _init_db() -> None:
    """建表 + 按版本号执行迁移 + 插入默认知识库、默认客服，全部在一个事务里。"""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    # autocommit=True：Python 不会自动开启 / 提交事务，executescript 也不会先偷偷 COMMIT，
    # 事务完全由下面的 BEGIN IMMEDIATE / COMMIT 控制（需要 Python 3.12+）
    c = sqlite3.connect(DB_PATH, timeout=30, autocommit=True)
    try:
        _set_wal(c)
        # IMMEDIATE：一开始就拿写锁。多个进程（比如后端和命令行入库）同时第一次打开老数据库时，后来的在这里等，
        # 拿到锁后再读版本号，读到的已经是升级后的，不会重复执行迁移
        c.execute("BEGIN IMMEDIATE")
        try:
            c.executescript(SCHEMA)
            version = c.execute("PRAGMA user_version").fetchone()[0]
            for i, sql in enumerate(MIGRATIONS[version:], start=version + 1):
                c.executescript(sql)
                c.execute(f"PRAGMA user_version = {i}")
            now = time.time()
            c.execute("INSERT OR IGNORE INTO kb (id, name, created) VALUES (?, ?, ?)", (config.DEFAULT_KB, "默认知识库", now))
            c.execute("INSERT OR IGNORE INTO bots (id, name, created) VALUES (?, ?, ?)", (DEFAULT_BOT, "默认客服", now))
            c.execute("COMMIT")
        except BaseException:
            c.execute("ROLLBACK")  # 中途出错整体回滚，下次启动重试
            raise
    finally:
        c.close()


def _set_wal(c: sqlite3.Connection, wait: float = 30) -> None:
    """切换到 WAL 日志模式（不能在事务里设置）。别的进程正在初始化（持有写锁）时这条会直接报 locked、
    不走 timeout 的等待，所以自己重试，等它完成。"""
    deadline = time.monotonic() + wait
    while True:
        try:
            c.execute("PRAGMA journal_mode=WAL")
            return
        except sqlite3.OperationalError as e:
            if "locked" not in str(e) or time.monotonic() > deadline:
                raise
            time.sleep(0.05)


def new_id() -> str:
    return secrets.token_hex(4)


def _dumps(v) -> str:
    return json.dumps(v, ensure_ascii=False)


def _bump() -> None:
    global faq_version
    faq_version += 1


# ---------------------------------------------------------------- 知识库列表（向量、原文件的增删在 kb.py）

def list_kbs() -> list[dict]:
    with connect() as c:
        rows = c.execute("SELECT * FROM kb ORDER BY id = 'default' DESC, created")
        return [dict(r) for r in rows]


def get_kb(kb_id: str) -> dict | None:
    with connect() as c:
        row = c.execute("SELECT * FROM kb WHERE id = ?", (kb_id,)).fetchone()
        return dict(row) if row else None


def add_kb(kb_id: str, name: str, description: str = "") -> dict:
    with connect() as c:
        c.execute("INSERT INTO kb (id, name, description, created) VALUES (?, ?, ?, ?)",
                  (kb_id, name.strip(), description.strip(), time.time()))
    return get_kb(kb_id)


def update_kb(kb_id: str, name: str | None = None, description: str | None = None) -> dict | None:
    with connect() as c:
        if name is not None:
            c.execute("UPDATE kb SET name = ? WHERE id = ?", (name.strip(), kb_id))
        if description is not None:
            c.execute("UPDATE kb SET description = ? WHERE id = ?", (description.strip(), kb_id))
    return get_kb(kb_id)


def remove_kb(kb_id: str) -> None:
    with connect() as c:
        c.execute("DELETE FROM kb WHERE id = ?", (kb_id,))


def bots_using_kb(kb_id: str) -> list[dict]:
    """正在用这个知识库回答的客服（开着"用知识库回答"、且选的是它），删除知识库前检查。"""
    out = []
    for b in list_bots():
        s = get_settings(b["id"])
        if s["kb"] == kb_id and s["use_kb"]:
            out.append(b)
    return out


def reset_kb_setting(kb_id: str) -> None:
    """知识库删除后，设置里还指着它的客服（"用知识库回答"关着的）改回默认知识库。"""
    with connect() as c:
        c.execute("UPDATE bot_settings SET value = ? WHERE key = 'kb' AND value = ?",
                  (_dumps(config.DEFAULT_KB), _dumps(kb_id)))


# ---------------------------------------------------------------- 客服实例

def list_bots() -> list[dict]:
    with connect() as c:
        rows = c.execute("SELECT * FROM bots ORDER BY id = 'default' DESC, created")
        return [dict(r) for r in rows]


def get_bot(bot: str) -> dict | None:
    with connect() as c:
        row = c.execute("SELECT * FROM bots WHERE id = ?", (bot,)).fetchone()
        return dict(row) if row else None


def add_bot(name: str, settings: dict | None = None) -> dict:
    bot = new_id()
    with connect() as c:
        c.execute("INSERT INTO bots (id, name, created) VALUES (?, ?, ?)", (bot, name.strip(), time.time()))
    if settings:
        save_settings(bot, settings)
    return get_bot(bot)


def rename_bot(bot: str, name: str) -> dict | None:
    with connect() as c:
        c.execute("UPDATE bots SET name = ? WHERE id = ?", (name.strip(), bot))
    return get_bot(bot)


def remove_bot(bot: str) -> None:
    """删除客服实例和它的全部数据：设置、问答库、对话记录、留言。"""
    with connect() as c:
        for table in ("bot_settings", "faq", "logs", "leads"):
            c.execute(f"DELETE FROM {table} WHERE bot = ?", (bot,))
        c.execute("DELETE FROM bots WHERE id = ?", (bot,))
    _bump()


# ---------------------------------------------------------------- 问答库（每个客服实例一份）

def _faq(row) -> dict:
    d = dict(row)
    d["similar"] = json.loads(d["similar"])
    d["enabled"] = bool(d["enabled"])
    return d


def clean_similar(items: list[str], question: str) -> list[str]:
    q = question.strip()
    return [s for s in dict.fromkeys(i.strip() for i in items) if s and s != q]


def list_faq(bot: str, q: str = "") -> list[dict]:
    with connect() as c:
        if q:
            like = f"%{q}%"
            rows = c.execute("SELECT * FROM faq WHERE bot = ? AND (question LIKE ? OR similar LIKE ? OR answer LIKE ?) "
                             "ORDER BY updated DESC", (bot, like, like, like))
        else:
            rows = c.execute("SELECT * FROM faq WHERE bot = ? ORDER BY updated DESC", (bot,))
        return [_faq(r) for r in rows]


def enabled_faq(bot: str) -> list[dict]:
    with connect() as c:
        return [_faq(r) for r in c.execute("SELECT * FROM faq WHERE bot = ? AND enabled = 1", (bot,))]


def top_faq_questions(bot: str, n: int) -> list[str]:
    with connect() as c:
        rows = c.execute("SELECT question FROM faq WHERE bot = ? AND enabled = 1 ORDER BY hits DESC, updated DESC "
                         "LIMIT ?", (bot, n))
        return [r[0] for r in rows]


def get_faq(faq_id: int) -> dict | None:
    with connect() as c:
        row = c.execute("SELECT * FROM faq WHERE id = ?", (faq_id,)).fetchone()
        return _faq(row) if row else None


def find_faq_by_question(bot: str, question: str) -> dict | None:
    with connect() as c:
        row = c.execute("SELECT * FROM faq WHERE bot = ? AND question = ?", (bot, question.strip())).fetchone()
        return _faq(row) if row else None


def save_faq(bot: str, question: str, answer: str, similar: list[str], enabled: bool = True,
             faq_id: int | None = None) -> dict | None:
    now = time.time()
    question, answer = question.strip(), answer.strip()
    similar = clean_similar(similar, question)
    with connect() as c:
        if faq_id is None:
            faq_id = c.execute("INSERT INTO faq (bot, question, similar, answer, enabled, created, updated) "
                               "VALUES (?, ?, ?, ?, ?, ?, ?)",
                               (bot, question, _dumps(similar), answer, int(enabled), now, now)).lastrowid
        elif not c.execute("UPDATE faq SET question = ?, similar = ?, answer = ?, enabled = ?, updated = ? "
                           "WHERE id = ? AND bot = ?",
                           (question, _dumps(similar), answer, int(enabled), now, faq_id, bot)).rowcount:
            return None
    _bump()
    return get_faq(faq_id)


def delete_faq(bot: str, faq_id: int) -> bool:
    with connect() as c:
        ok = c.execute("DELETE FROM faq WHERE id = ? AND bot = ?", (faq_id, bot)).rowcount > 0
    if ok:
        _bump()
    return ok


def hit_faq(faq_id: int) -> None:
    with connect() as c:
        c.execute("UPDATE faq SET hits = hits + 1 WHERE id = ?", (faq_id,))


# ---------------------------------------------------------------- 设置（每个客服实例一份）

def get_settings(bot: str) -> dict:
    with connect() as c:
        rows = c.execute("SELECT key, value FROM bot_settings WHERE bot = ?", (bot,)).fetchall()
    s = dict(DEFAULT_SETTINGS)
    s.update({k: json.loads(v) for k, v in rows if k in DEFAULT_SETTINGS})
    return s


def save_settings(bot: str, patch: dict) -> dict:
    with connect() as c:
        for k, v in patch.items():
            if k in DEFAULT_SETTINGS:
                c.execute("INSERT INTO bot_settings (bot, key, value) VALUES (?, ?, ?) "
                          "ON CONFLICT(bot, key) DO UPDATE SET value = excluded.value", (bot, k, _dumps(v)))
    return get_settings(bot)


# ---------------------------------------------------------------- 对话记录

LOG_FILTERS = {
    "all": "1 = 1",
    "unresolved": "(kind IN ('none', 'error') OR feedback = -1)",  # 没答上、出错、或者客户点了"没用"
    "faq": "kind = 'faq'",
    "kb": "kind = 'kb'",
    "down": "feedback = -1",
}


def add_log(**f) -> int:
    with connect() as c:
        return c.execute(
            "INSERT INTO logs (bot, session, question, query, answer, kind, faq_id, score, sources, duration_ms, "
            "created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (f.get("bot", DEFAULT_BOT), f.get("session"), f["question"], f.get("query"), f.get("answer", ""),
             f["kind"], f.get("faq_id"), f.get("score"), _dumps(f.get("sources", [])), f.get("duration_ms"),
             time.time())).lastrowid


def list_logs(bot: str, filter: str = "all", q: str = "", limit: int = 50, offset: int = 0) -> dict:
    where, args = ["bot = ?", LOG_FILTERS.get(filter, "1 = 1")], [bot]
    if q:
        where.append("(question LIKE ? OR answer LIKE ?)")
        args += [f"%{q}%", f"%{q}%"]
    sql = " AND ".join(where)
    with connect() as c:
        total = c.execute(f"SELECT COUNT(*) FROM logs WHERE {sql}", args).fetchone()[0]
        rows = c.execute(f"SELECT * FROM logs WHERE {sql} ORDER BY id DESC LIMIT ? OFFSET ?", [*args, limit, offset])
        items = [dict(r) | {"sources": json.loads(r["sources"])} for r in rows]
    return {"total": total, "items": items}


def set_feedback(bot: str, log_id: int, value: int | None) -> bool:
    with connect() as c:
        return c.execute("UPDATE logs SET feedback = ? WHERE id = ? AND bot = ?", (value, log_id, bot)).rowcount > 0


def stats(bot: str, days: int = 7) -> dict:
    since = time.time() - days * 86400
    with connect() as c:
        r = c.execute(
            "SELECT COUNT(*), COUNT(DISTINCT session), SUM(kind = 'faq'), SUM(kind = 'kb'), "
            "SUM(kind IN ('none', 'error')), SUM(feedback = 1), SUM(feedback = -1), AVG(duration_ms) "
            "FROM logs WHERE bot = ? AND created >= ?", (bot, since)).fetchone()
        faq_total, faq_enabled = c.execute("SELECT COUNT(*), SUM(enabled) FROM faq WHERE bot = ?", (bot,)).fetchone()
        leads_new = c.execute("SELECT COUNT(*) FROM leads WHERE bot = ? AND status = 'new'", (bot,)).fetchone()[0]
    total = r[0] or 0
    return {"days": days, "questions": total, "sessions": r[1] or 0, "faq": r[2] or 0, "kb": r[3] or 0,
            "unresolved": r[4] or 0, "up": r[5] or 0, "down": r[6] or 0,
            "avg_ms": round(r[7]) if r[7] is not None else None,
            "resolved_rate": round(1 - (r[4] or 0) / total, 3) if total else None,
            "faq_total": faq_total or 0, "faq_enabled": faq_enabled or 0, "leads_new": leads_new}


# ---------------------------------------------------------------- 客户留言

def add_lead(bot: str, session: str | None, name: str, contact: str, message: str, question: str) -> int:
    with connect() as c:
        return c.execute("INSERT INTO leads (bot, session, name, contact, message, question, created) "
                         "VALUES (?, ?, ?, ?, ?, ?, ?)",
                         (bot, session, name.strip(), contact.strip(), message.strip(), question.strip(),
                          time.time())).lastrowid


def list_leads(bot: str, status: str | None = None) -> list[dict]:
    with connect() as c:
        if status:
            rows = c.execute("SELECT * FROM leads WHERE bot = ? AND status = ? ORDER BY id DESC", (bot, status))
        else:
            rows = c.execute("SELECT * FROM leads WHERE bot = ? ORDER BY id DESC", (bot,))
        return [dict(r) for r in rows]


def set_lead_status(bot: str, lead_id: int, status: str) -> bool:
    with connect() as c:
        return c.execute("UPDATE leads SET status = ? WHERE id = ? AND bot = ?", (status, lead_id, bot)).rowcount > 0
