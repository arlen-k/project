"""老版本数据库（没有多客服、多知识库）启动时自动升级，数据归到默认客服。"""
import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import service_db as db

SRC = Path(__file__).resolve().parent.parent / "src"


def test_old_database_is_migrated(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    with sqlite3.connect(path) as c:
        c.executescript(db.SCHEMA)  # 老版本只有这些表
        c.execute("INSERT INTO settings (key, value) VALUES ('name', ?)", (json.dumps("老客服"),))
        c.execute("INSERT INTO faq (question, answer, created, updated) VALUES ('q', 'a', 0, 0)")
        c.execute("INSERT INTO logs (question, kind, created) VALUES ('q', 'faq', 0)")
        c.execute("INSERT INTO leads (contact, created) VALUES ('138', 0)")

    monkeypatch.setattr(db, "DB_PATH", path)
    monkeypatch.setattr(db, "_ready", False)
    assert db.get_settings("default")["name"] == "老客服"
    assert [f["question"] for f in db.list_faq("default")] == ["q"]
    assert db.list_logs("default")["total"] == 1
    assert len(db.list_leads("default")) == 1
    assert {b["id"] for b in db.list_bots()} == {"default"}
    assert {k["id"] for k in db.list_kbs()} == {"default"}
    with db.connect() as c:
        assert c.execute("PRAGMA user_version").fetchone()[0] == len(db.MIGRATIONS)

    monkeypatch.setattr(db, "_ready", False)  # 再启动一次：不会重复执行迁移
    assert db.get_settings("default")["name"] == "老客服"


CHILD = """
import sys, time
from pathlib import Path
import service_db as db
go = Path(sys.argv[1])
while not go.exists():
    time.sleep(0.001)
print(len(db.list_bots()))
"""


def test_several_processes_opening_old_database_at_once(tmp_path):
    # 后端、命令行入库同时第一次打开老数据库：只有一个执行迁移，其他的等它完成，都不能报错
    home = tmp_path / "home"
    (home / "data").mkdir(parents=True)
    with sqlite3.connect(home / "data" / "service.db") as c:
        c.executescript(db.SCHEMA)
        c.execute("INSERT INTO settings (key, value) VALUES ('name', ?)", (json.dumps("老客服"),))
    go = tmp_path / "go"
    env = {**os.environ, "RAG_HOME": str(home)}
    procs = [subprocess.Popen([sys.executable, "-c", CHILD, str(go)], cwd=SRC, env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) for _ in range(3)]
    time.sleep(2)  # 等子进程都导入完，再同时放行
    go.touch()
    results = [p.communicate(timeout=120) for p in procs]
    for p, (out, err) in zip(procs, results):
        assert p.returncode == 0, err.decode(errors="replace")
        assert out.decode().strip() == "1"
    with sqlite3.connect(home / "data" / "service.db") as c:
        assert c.execute("PRAGMA user_version").fetchone()[0] == len(db.MIGRATIONS)
        assert c.execute("SELECT COUNT(*) FROM bot_settings WHERE bot = 'default' AND key = 'name'").fetchone()[0] == 1
