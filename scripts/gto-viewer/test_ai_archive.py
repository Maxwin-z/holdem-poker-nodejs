"""AI 会话存档（ai_archive.py）的测试。默认只用标准库、不连库。

    python3 scripts/gto-viewer/test_ai_archive.py

真库测试（建表 + 写中文 + 读回）要 pymysql 和一个能随便建表的库，设了 GTO_TEST_MYSQL_* 才跑：

    GTO_TEST_MYSQL_HOST=127.0.0.1 GTO_TEST_MYSQL_PORT=3306 GTO_TEST_MYSQL_USER=root \\
    GTO_TEST_MYSQL_PASSWORD= GTO_TEST_MYSQL_DATABASE=gto_test python3 scripts/gto-viewer/test_ai_archive.py
"""

import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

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
        self.conn.db.executed.append((sql.split("(")[0].strip(), args))

    def fetchone(self):
        return ("8.0.36",)


class FakeConn:
    def __init__(self, db, fail_writes=0):
        self.db, self.fail_writes, self.closed = db, fail_writes, False
        self._secure = True

    def cursor(self):
        return FakeCursor(self)

    def close(self):
        self.closed = True


class FakeDB:
    """connect 工厂：记连了几次、执行了哪些语句；down=True 时连不上。"""

    def __init__(self, down=False, fail_writes=0):
        self.down, self.fail_writes = down, fail_writes
        self.connects, self.executed, self.conns = 0, [], []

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
        self.assertEqual(sum(1 for s, _ in db.executed if s.startswith("CREATE TABLE")), 2)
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
