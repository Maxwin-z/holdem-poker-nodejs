"""AI 会话存档（ai_archive.py）的测试。默认只用标准库、不连库。

    python3 scripts/gto-viewer/test_ai_archive.py

真库测试（建表 + 写中文 + 读回）要 pymysql 和一个能随便建表的库，设了 GTO_TEST_MYSQL_* 才跑：

    GTO_TEST_MYSQL_HOST=127.0.0.1 GTO_TEST_MYSQL_PORT=3306 GTO_TEST_MYSQL_USER=root \\
    GTO_TEST_MYSQL_PASSWORD= GTO_TEST_MYSQL_DATABASE=gto_test python3 scripts/gto-viewer/test_ai_archive.py
"""

import hashlib
import json
import os
import re
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ai_agent_registry                           # noqa: E402
import ai_archive                                  # noqa: E402
import server                                      # noqa: E402
from ai_archive import Archive, make_record        # noqa: E402
from ai_proxy import AIError, AIProxy, AIUsage     # noqa: E402
from test_ai_proxy import KEY, REPLY, Upstream, chat_body  # noqa: E402
from test_billing import Clock, FakeViewer         # noqa: E402

CONV = "3F2504E0-4F89-41D3-9A0C-0305E82C3301"
SYSTEM = {"role": "system", "content": "你是德州扑克教练"}
TOOLS = [{"type": "function", "function": {"name": "update_spot"}}]
CALL = {"id": "c1", "type": "function", "function": {"name": "update_spot", "arguments": "{\"board\":\"Ah7h2c\"}"}}


def payload(*messages, tools=TOOLS):
    return {"messages": [SYSTEM, *messages], "tools": tools, "temperature": 0.3}


def record(p, reply=None, **kw):
    args = dict(atid="atid-1", plan="pro", conversation=CONV, status=200, ms=12, now=1_700_000_000.0)
    args.update(kw)
    return make_record(p, reply, **args)


class MakeRecordTests(unittest.TestCase):
    def test_first_question(self):
        r = record(payload({"role": "user", "content": "BTN 开 2.5，我 BB 拿 AJo 怎么打"}), REPLY)
        self.assertEqual(json.loads(r["new_messages"]), [{"role": "user", "content": "BTN 开 2.5，我 BB 拿 AJo 怎么打"}])
        self.assertEqual(r["user_text"], "BTN 开 2.5，我 BB 拿 AJo 怎么打")
        self.assertEqual(r["reply_text"], "好")
        self.assertIsNone(r["tool_calls"])
        self.assertEqual((r["prompt_tokens"], r["completion_tokens"]), (12, 3))
        self.assertEqual(r["n_messages"], 2)
        self.assertEqual(r["conversation"], CONV.lower())
        self.assertEqual(r["system_prompt"], "你是德州扑克教练")
        self.assertEqual(str(r["created_at"]), "2023-11-14 22:13:20")   # UTC，不带时区

    def test_tool_round_only_keeps_tool_results(self):
        p = payload({"role": "user", "content": "翻牌 Ah7h2c"},
                    {"role": "assistant", "content": None, "tool_calls": [CALL]},
                    {"role": "tool", "tool_call_id": "c1", "content": "{\"status\":\"result\"}"})
        reply = {"model": "deepseek-chat", "choices": [{"message": {"role": "assistant", "content": "", "tool_calls": [CALL]}}]}
        r = record(p, reply)
        self.assertEqual([m["role"] for m in json.loads(r["new_messages"])], ["tool"])
        self.assertIsNone(r["user_text"])
        self.assertEqual(json.loads(r["tool_calls"]), [CALL])
        self.assertEqual(r["model"], "deepseek-chat")

    def test_follow_up_after_tool_results_and_reply(self):
        p = payload({"role": "user", "content": "第一问"},
                    {"role": "assistant", "content": None, "tool_calls": [CALL]},
                    {"role": "tool", "tool_call_id": "c1", "content": "{}"},
                    {"role": "assistant", "content": "解释"},
                    {"role": "user", "content": "[App] 用户刚才点选补充了：位置 → BTN。\n那转牌呢"})
        r = record(p)
        self.assertEqual(r["user_text"], "[App] 用户刚才点选补充了：位置 → BTN。\n那转牌呢")
        self.assertEqual(len(json.loads(r["new_messages"])), 1)

    def test_error_has_no_reply_and_bad_conversation_is_null(self):
        r = record(payload({"role": "user", "content": "x"}), None, status="net", conversation="not-a-uuid")
        self.assertEqual(r["status"], "net")
        self.assertIsNone(r["reply_text"])
        self.assertIsNone(r["prompt_tokens"])
        self.assertIsNone(r["conversation"])
        self.assertIsNone(record(payload({"role": "user", "content": "x"}), conversation=None)["conversation"])

    def test_prompt_hash_follows_system_and_tools(self):
        a = record(payload({"role": "user", "content": "1"}))
        b = record(payload({"role": "user", "content": "2"}))
        c = record(payload({"role": "user", "content": "1"}, tools=[]))
        self.assertEqual(a["prompt_hash"], b["prompt_hash"])
        self.assertNotEqual(a["prompt_hash"], c["prompt_hash"])
        self.assertEqual(len(a["prompt_hash"]), 64)


class FakeCursor:
    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def execute(self, sql, args=None):
        if self.conn.fail_writes and sql.startswith("INSERT"):
            self.conn.fail_writes -= 1
            raise OSError("server has gone away")
        if sql.startswith("ALTER") and self.conn.db.deny_alter:
            raise PermissionError("(1142, \"ALTER command denied to user\")")
        self.conn.db.executed.append((sql.split("(")[0].strip(), args))
        self.conn.db.sql.append(sql)
        self.rows = [(c,) for c in self.conn.db.columns] if "information_schema.COLUMNS" in sql else []

    def fetchone(self):
        return ("8.0.36",)

    def fetchall(self):
        return self.rows


class FakeConn:
    def __init__(self, db, fail_writes=0):
        self.db, self.fail_writes, self.closed = db, fail_writes, False
        self._secure = True

    def cursor(self):
        return FakeCursor(self)

    def close(self):
        self.closed = True


# 现在的 ai_turns 全部列名（information_schema 查出来的）
ALL_COLUMNS = ["id", "created_at", "atid", "plan", "conversation", "status", "ms", "model", "prompt_tokens",
               "completion_tokens", "prompt_hash", "n_messages", "user_text", "reply_text", "tool_calls",
               "new_messages"] + [name for name, _ in ai_archive.NEW_TURN_COLUMNS]


class FakeDB:
    """connect 工厂：记连了几次、执行了哪些语句；down=True 时连不上。
    columns：information_schema 回的 ai_turns 列名（默认已经是新表）；deny_alter：ALTER 没权限。"""

    def __init__(self, down=False, fail_writes=0, columns=ALL_COLUMNS, deny_alter=False):
        self.down, self.fail_writes = down, fail_writes
        self.columns, self.deny_alter = list(columns), deny_alter
        self.connects, self.executed, self.conns, self.sql = 0, [], [], []

    def __call__(self, cfg):
        self.connects += 1
        if self.down:
            raise ConnectionRefusedError("(2003, \"Can't connect to MySQL server\")")
        conn = FakeConn(self, self.fail_writes)
        self.fail_writes = 0
        self.conns.append(conn)
        return conn

    def turns(self):
        return [a for s, a in self.executed if s.startswith("INSERT INTO ai_turns")]

    def prompts(self):
        return [a for s, a in self.executed if s.startswith("INSERT IGNORE INTO ai_prompts")]

    def feedback(self):
        return [(s.split()[0], a) for s, a in self.executed if "ai_feedback" in s and not s.startswith("CREATE")]

    def turn_row(self, i=-1):
        """第 i 条 INSERT INTO ai_turns 的参数，按列名取。"""
        cols = ai_archive.INSERT_TURN.split("(")[1].split(")")[0].replace(" ", "").split(",")
        return dict(zip(cols, self.turns()[i]))


CFG = {"host": "db", "port": 3306, "user": "u", "password": "p", "database": "d"}


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.logs = []

    def make(self, db, start=True):
        return Archive(CFG, connect=db, log=lambda t, **_: self.logs.append(t), clock=self.clock, start=start)

    def test_writes_turns_and_dedupes_prompts(self):
        db = FakeDB()
        a = self.make(db)
        p = payload({"role": "user", "content": "问"})
        a.submit(record(p, REPLY))
        a.submit(record(p, REPLY))
        a.drain()
        self.assertEqual(len(db.turns()), 2)
        self.assertEqual(len(db.prompts()), 1)
        self.assertEqual(db.connects, 1)
        self.assertEqual(sum(1 for s, _ in db.executed if s.startswith("CREATE TABLE")), 3)
        self.assertFalse(any(s.startswith("ALTER") for s, _ in db.executed))   # 新表不用补列
        self.assertEqual(db.turns()[0][11], "问")             # user_text
        self.assertTrue(any("连上了" in t and "TLS" in t for t in self.logs))

    def test_down_database_drops_without_hammering(self):
        db = FakeDB(down=True)
        a = self.make(db)
        for _ in range(5):
            a.submit(record(payload({"role": "user", "content": "问"})))
        a.drain()
        self.assertEqual(db.connects, 1)                       # 启动那次；30 秒内不再试
        self.assertEqual(a.dropped, 5)
        self.assertEqual(sum("连不上" in t for t in self.logs), 1)
        self.clock.now += ai_archive.RETRY_AFTER + 1
        db.down = False
        a.submit(record(payload({"role": "user", "content": "问"})))
        a.drain()
        self.assertEqual(len(db.turns()), 1)

    def test_stale_connection_reconnects_once(self):
        db = FakeDB(fail_writes=1)
        a = self.make(db)
        a.submit(record(payload({"role": "user", "content": "问"})))
        a.drain()
        self.assertEqual(db.connects, 2)
        self.assertTrue(db.conns[0].closed)
        self.assertEqual(len(db.turns()), 1)
        self.assertEqual(a.dropped, 0)

    def test_full_queue_drops(self):
        a = self.make(FakeDB(), start=False)
        for _ in range(ai_archive.QUEUE_MAX + 3):
            a.submit({"x": 1})
        self.assertEqual(a.dropped, 3)
        self.assertEqual(sum("队列满了" in t for t in self.logs), 1)

    def test_from_env(self):
        base = {"GTO_MYSQL_HOST": "db", "GTO_MYSQL_USER": "u", "GTO_MYSQL_PASSWORD": "p", "GTO_MYSQL_DATABASE": "d"}
        a, note = Archive.from_env({**base, "GTO_MYSQL_USER": "", "GTO_MYSQL_PASSWORD": "  "})
        self.assertIsNone(a)
        self.assertIn("USER、PASSWORD", note)
        a, note = Archive.from_env({**base, "GTO_MYSQL_PORT": "33o6"})
        self.assertIsNone(a)
        self.assertIn("PORT", note)
        a, note = Archive.from_env({**base, "GTO_MYSQL_PORT": ""}, connect=FakeDB(), start=False)
        self.assertEqual(a.cfg["port"], 3306)
        self.assertIn("开：u@db:3306/d", note)
        self.assertNotIn("p", note.replace("开：u@db:3306/d", ""))  # 密码不进日志


OLD_COLUMNS = ALL_COLUMNS[:16]          # 808f19b 建的老表


class MigrationAndNumcheckTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.logs = []

    def make(self, db):
        return Archive(CFG, connect=db, log=lambda t, **_: self.logs.append(t), clock=self.clock)

    def test_old_table_gets_missing_columns_in_one_alter(self):
        db = FakeDB(columns=OLD_COLUMNS + ["agent"])         # 补过一半也行
        a = self.make(db)
        a.submit(record(payload({"role": "user", "content": "问"}), REPLY))
        a.drain()
        [alter] = [q for q in db.sql if q.startswith("ALTER")]
        want = [n for n, _ in ai_archive.NEW_TURN_COLUMNS if n != "agent"]
        self.assertTrue(alter.startswith("ALTER TABLE ai_turns ADD COLUMN variant VARCHAR(64) NULL"), alter)
        self.assertEqual(re.findall(r"ADD COLUMN (\w+)", alter), want)
        self.assertTrue(any(q.startswith("SELECT COLUMN_NAME FROM information_schema.COLUMNS") for q in db.sql))
        self.assertEqual(len(db.turns()), 1)
        self.assertTrue(any("补了 7 列" in t for t in self.logs), self.logs)

    def test_create_table_and_migration_list_agree(self):
        create = ai_archive.SCHEMA[0]
        for name, ddl in ai_archive.NEW_TURN_COLUMNS:
            self.assertIn(f"  {name} {ddl},", create)

    def test_alter_denied_drops_and_logs_distinct_line(self):
        db = FakeDB(columns=OLD_COLUMNS, deny_alter=True)
        a = self.make(db)
        for _ in range(3):
            a.submit(record(payload({"role": "user", "content": "问"}), REPLY))
        a.drain()
        self.assertEqual((len(db.turns()), a.dropped), (0, 3))
        self.assertEqual(sum("加列失败" in t and "ALTER" in t for t in self.logs), 1, self.logs)
        self.assertTrue(db.conns[0].closed)

    def test_numcheck_runs_in_writer_and_lands_in_row(self):
        db = FakeDB()
        a = self.make(db)
        tool = json.dumps({"range": {"strategy": {"check": "57%", "bet 33%": "43%"}}})
        p = payload({"role": "user", "content": "翻牌 Ah7h2c 我 BB 怎么打"},
                    {"role": "assistant", "content": None, "tool_calls": [CALL]},
                    {"role": "tool", "tool_call_id": "c1", "content": tool})
        r = record(p, {"choices": [{"message": {"role": "assistant", "content": "57% 过牌，43% 小注，大约 40% donk"}}],
                       "usage": {"prompt_tokens": 900, "completion_tokens": 30, "prompt_cache_hit_tokens": 640,
                                 "prompt_cache_miss_tokens": 260,
                                 "completion_tokens_details": {"reasoning_tokens": 12}}},
                   agent="2", variant="coach-a", locale="zh-Hans", turn="6F9619FF-8B86-D011-B42D-00C04FC964FF")
        self.assertNotIn("ungrounded_numbers", r)              # 请求线程不算
        a.submit(r)
        # 只调工具、没有正文的回复：不核对 → NULL
        a.submit(record(p, {"choices": [{"message": {"role": "assistant", "content": "", "tool_calls": [CALL]}}]}))
        # 出错的：NULL
        a.submit(record(p, None, status="net"))
        a.drain()
        row = db.turn_row(0)
        self.assertEqual(json.loads(row["ungrounded_numbers"]), ["40%"])
        self.assertEqual((row["agent"], row["variant"], row["locale"], row["turn"]),
                         ("2", "coach-a", "zh-Hans", "6f9619ff-8b86-d011-b42d-00c04fc964ff"))
        self.assertEqual((row["cache_hit_tokens"], row["cache_miss_tokens"], row["reasoning_tokens"]), (640, 260, 12))
        self.assertIsNone(db.turn_row(1)["ungrounded_numbers"])
        self.assertIsNone(db.turn_row(2)["ungrounded_numbers"])
        self.assertIsNone(db.turn_row(2)["agent"])
        self.assertFalse(any("40%" in t for t in self.logs))  # 核对出的数是回复内容，不进日志

    def test_system_prompt_numbers_count_as_sources(self):
        db = FakeDB()
        a = self.make(db)
        p = {"messages": [{"role": "system", "content": "near-indifferent: gap < 0.05bb"},
                          {"role": "user", "content": "x"}], "tools": []}
        a.submit(record(p, {"choices": [{"message": {"content": "差不到 0.05bb 算无差别"}}]}))
        a.drain()
        self.assertEqual(json.loads(db.turn_row()["ungrounded_numbers"]), [])

    def test_numcheck_failure_is_null_not_drop(self):
        db = FakeDB()
        a = self.make(db)
        r = record(payload({"role": "user", "content": "x"}), REPLY)
        r["reply_text"], r["check_sources"] = "大约 40%", 5    # 让 ungrounded() 抛异常
        a.submit(r)
        a.drain()
        self.assertEqual(len(db.turns()), 1)
        self.assertIsNone(db.turn_row()["ungrounded_numbers"])

    def test_agent_prompt_hash_uses_variant_text_without_locale(self):
        sent = {"messages": [{"role": "system", "content": "PROMPT\nApp UI locale: de"}, {"role": "user", "content": "x"}],
                "tools": TOOLS}
        r = record(sent, system="PROMPT\n", agent="2", variant="coach-a", locale="de")
        self.assertEqual(r["system_prompt"], "PROMPT\n")
        self.assertEqual(r["prompt_hash"], ai_agent_registry.prompt_hash("PROMPT\n", TOOLS))
        legacy = record(payload({"role": "user", "content": "1"}))
        self.assertEqual(legacy["prompt_hash"], hashlib.sha256(
            ("你是德州扑克教练" + "\n\0\n" + json.dumps(TOOLS, ensure_ascii=False, separators=(",", ":"))).encode()
        ).hexdigest())                                          # 老记录的 hash 不变


class FeedbackTests(unittest.TestCase):
    def test_upsert_and_delete(self):
        db = FakeDB()
        a = Archive(CFG, connect=db, log=lambda *a, **_: None, clock=Clock())
        conv, turn = CONV, "6F9619FF-8B86-D011-B42D-00C04FC964FF"
        a.submit(ai_archive.make_feedback(atid="atid-1", conversation=conv, turn=turn, rating=1, reason=None, now=1e9))
        a.submit(ai_archive.make_feedback(atid="atid-1", conversation=conv, turn=turn, rating=-1, reason=" 太长 ",
                                          now=1e9 + 5))
        a.submit(ai_archive.make_feedback(atid="atid-1", conversation=conv, turn=turn, rating=0, reason=None, now=1e9))
        a.drain()
        (k1, up1), (k2, up2), (k3, delete) = db.feedback()
        self.assertEqual((k1, k2, k3), ("INSERT", "INSERT", "DELETE"))
        self.assertEqual(up1[1:], ("atid-1", conv.lower(), turn.lower(), 1, None))
        self.assertEqual(up2[1:], ("atid-1", conv.lower(), turn.lower(), -1, "太长"))
        self.assertEqual(delete, ("atid-1", conv.lower(), turn.lower()))
        self.assertIn("ON DUPLICATE KEY UPDATE", ai_archive.UPSERT_FEEDBACK)
        self.assertIn("UNIQUE KEY one_per_turn (atid, conversation, turn)", ai_archive.SCHEMA[2])
        self.assertEqual(db.turns(), [])


class SinkThatBreaks:
    def submit(self, record):
        raise RuntimeError("坏了")


class Sink:
    def __init__(self):
        self.records = []

    def submit(self, record):
        self.records.append(record)


class ProxyArchiveTests(unittest.TestCase):
    def make(self, archive, send):
        tmp = tempfile.mkdtemp()
        self.logs = []
        return AIProxy(KEY, AIUsage(Path(tmp) / "usage.sqlite"), pro_daily=5, clock=Clock(), send=send,
                       log=lambda *a, **_: self.logs.append(a[0]), archive=archive)

    def test_ok_reply_is_archived(self):
        sink = Sink()
        proxy = self.make(sink, lambda *a: (200, json.dumps(REPLY).encode()))
        body, headers = proxy.chat(chat_body(), "atid-1", "pro", conversation=CONV)
        self.assertEqual(json.loads(body), REPLY)
        [r] = sink.records
        self.assertEqual((r["status"], r["reply_text"], r["conversation"]), ("200", "好", CONV.lower()))

    def test_broken_archive_never_hurts_reply_or_quota(self):
        proxy = self.make(SinkThatBreaks(), lambda *a: (200, json.dumps(REPLY).encode()))
        body, headers = proxy.chat(chat_body(), "atid-1", "pro")
        self.assertEqual(json.loads(body), REPLY)
        self.assertEqual(dict(headers)["X-Gto-AI-Left"], "4")
        self.assertTrue(any("存档 记录没摘成" in t for t in self.logs))

    def test_broken_archive_never_hurts_agent_reply_counts_or_feedback(self):
        proxy = self.make(SinkThatBreaks(), lambda *a: (200, json.dumps(REPLY).encode()))
        proxy.registry = ai_agent_registry.Registry(ai_agent_registry.DEFAULT_DIR, log=lambda *a, **_: None)
        turn = "6F9619FF-8B86-D011-B42D-00C04FC964FF"
        body, headers = proxy.chat({"messages": [{"role": "user", "content": "x"}]}, "atid-1", "pro",
                                   agent="2", turn=turn, locale="en")
        self.assertEqual(json.loads(body), REPLY)
        self.assertEqual(dict(headers)["X-Gto-AI-Left"], "39")
        self.assertEqual(proxy.feedback({"conversation": CONV, "turn": turn, "rating": 1}, "atid-1"), {"ok": True})
        self.assertTrue(any("存档 记录没摘成" in t for t in self.logs))
        self.assertTrue(any("反馈 没交给存档" in t for t in self.logs))

    def test_upstream_failures_are_archived_with_status(self):
        sink = Sink()

        def down(*a):
            raise OSError("timeout")
        proxy = self.make(sink, lambda *a: (500, b'{"error":{"message":"boom"}}'))
        with self.assertRaises(AIError):
            proxy.chat(chat_body(), "atid-1", "pro")
        proxy.send = down
        with self.assertRaises(AIError):
            proxy.chat(chat_body(), "atid-1", "pro")
        self.assertEqual([r["status"] for r in sink.records], ["500", "net"])
        self.assertTrue(all(r["reply_text"] is None for r in sink.records))

    def test_blocked_calls_are_not_archived(self):
        sink = Sink()
        proxy = self.make(sink, lambda *a: (200, json.dumps(REPLY).encode()))
        with self.assertRaises(AIError):
            proxy.chat(chat_body(), "atid-1", "free")          # 免费 0 次 → 402，没到上游
        self.assertEqual(sink.records, [])

    def test_logs_never_carry_content(self):
        sink = Sink()
        proxy = self.make(sink, lambda *a: (200, json.dumps(REPLY).encode()))
        proxy.chat(chat_body(), "atid-1", "pro")
        self.assertFalse(any("问题" in t or "好" in t for t in self.logs))


class HttpHeaderTest(unittest.TestCase):
    def test_conversation_header_reaches_archive(self):
        up = Upstream()
        sink = Sink()

        class H(server.Handler):
            viewer = FakeViewer()
            limiter = None
            billing = None
            ai = AIProxy(KEY, AIUsage(Path(tempfile.mkdtemp()) / "usage.sqlite"), endpoint=up.url, timeout=5,
                         log=lambda *a, **_: None, archive=sink)

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{httpd.server_address[1]}/api/ai/chat",
                                         data=json.dumps(chat_body()).encode(), method="POST",
                                         headers={"Content-Type": "application/json", "X-Gto-Conversation": CONV})
            with urllib.request.urlopen(req) as r:
                self.assertEqual(r.status, 200)
        finally:
            httpd.shutdown()
            up.httpd.shutdown()
        [rec] = sink.records
        self.assertEqual((rec["atid"], rec["conversation"]), ("local", CONV.lower()))


@unittest.skipUnless(os.environ.get("GTO_TEST_MYSQL_DATABASE"), "没设 GTO_TEST_MYSQL_*：跳过真库测试")
class RealMySQLTest(unittest.TestCase):
    def test_schema_and_chinese_round_trip(self):
        import pymysql
        env = {k.replace("GTO_TEST_MYSQL_", "GTO_MYSQL_"): v for k, v in os.environ.items()
               if k.startswith("GTO_TEST_MYSQL_")}
        logs = []
        a, note = Archive.from_env(env, log=lambda t, **_: logs.append(t))
        self.assertIsNotNone(a, note)
        text = "BTN 开 2.5，我 BB 拿 A♥J♣ 怎么打？🂡"
        p = payload({"role": "user", "content": text})
        a.submit(record(p, REPLY))
        a.submit(record(p, None, status="net", conversation=None))
        # 接近上限：两条各 16000 字的中文（单条上限），合起来超过 TEXT 的 64 KB，严格模式下也要写得进
        big = "翻" * 16000
        a.submit(record(payload({"role": "tool", "tool_call_id": "c1", "content": big},
                                {"role": "user", "content": big}, {"role": "user", "content": big})))
        a.drain()
        self.assertEqual(a.dropped, 0, logs)
        print("\n   " + "\n   ".join(logs))
        c = a.cfg
        conn = pymysql.connect(host=c["host"], port=c["port"], user=c["user"], password=c["password"],
                               database=c["database"], charset="utf8mb4")
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT status, user_text, reply_text, conversation, new_messages FROM ai_turns"
                            " ORDER BY id DESC LIMIT 3")
                biggest, *rows = cur.fetchall()
                cur.execute("SELECT system_prompt FROM ai_prompts WHERE hash = %s", (record(p)["prompt_hash"],))
                prompt = cur.fetchone()
        finally:
            conn.close()
        self.assertEqual(rows[1][:4], ("200", text, "好", CONV.lower()))
        self.assertEqual(rows[0][0], "net")
        self.assertIsNone(rows[0][3])
        self.assertEqual(json.loads(rows[1][4])[0]["content"], text)
        self.assertEqual(prompt, ("你是德州扑克教练",))
        self.assertEqual(len(biggest[1]), 32002)
        self.assertEqual(len(json.loads(biggest[4])), 3)


if __name__ == "__main__":
    unittest.main()
