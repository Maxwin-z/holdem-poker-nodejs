"""AI 代理（ai_proxy.py + server.py 的 /api/ai/chat）的测试。只用标准库，不连 DeepSeek。

    python3 scripts/gto-viewer/test_ai_proxy.py
"""

import json
import shutil
import sys
import tempfile
import threading
import unittest
import uuid
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ai_agent_registry                          # noqa: E402
import ai_proxy                                   # noqa: E402
import server                                     # noqa: E402
from ai_agent_registry import Registry, with_locale  # noqa: E402
from ai_proxy import AIProxy, AIUsage, validate, AIError  # noqa: E402
from test_billing import NOW, Clock, FakeViewer, app_jws, make_billing, tx_jws  # noqa: E402

KEY = "sk-test-not-real"
REPLY = {"id": "x", "choices": [{"index": 0, "message": {"role": "assistant", "content": "好"},
                                 "finish_reason": "stop"}],
         "usage": {"prompt_tokens": 12, "completion_tokens": 3}}


class Upstream:
    """假的 DeepSeek：记下收到的请求，按 self.reply 回 (状态码, 报文)。"""

    def __init__(self):
        self.requests, self.reply = [], (200, REPLY)
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                outer.requests.append({"auth": self.headers.get("Authorization"), "body": json.loads(body)})
                status, payload = outer.reply
                data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/chat/completions"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()


def chat_body(n=1, **extra):
    msgs = [{"role": "system", "content": "你是助手"}] + [{"role": "user", "content": f"问题 {i}"} for i in range(n)]
    return {"messages": msgs, "tools": [{"type": "function", "function": {"name": "update_spot"}}],
            "temperature": 0.2, **extra}


class ValidateTests(unittest.TestCase):
    def test_strips_client_model_and_unknown_fields(self):
        out = validate({"messages": [{"role": "user", "content": "hi", "secret": 1}], "model": "deepseek-reasoner",
                        "max_tokens": 99999, "temperature": 9})
        self.assertEqual(out, {"messages": [{"role": "user", "content": "hi"}], "temperature": 1.5})

    def test_keeps_tool_round_trip_fields(self):
        call = [{"id": "c1", "type": "function", "function": {"name": "update_spot", "arguments": "{}"}}]
        out = validate({"messages": [{"role": "assistant", "content": None, "tool_calls": call},
                                     {"role": "tool", "tool_call_id": "c1", "content": "{}"}]})
        self.assertEqual(out["messages"][0]["tool_calls"], call)
        self.assertEqual(out["messages"][1]["tool_call_id"], "c1")

    def test_rejects(self):
        bad = [{}, {"messages": []}, {"messages": "hi"},
               {"messages": [{"role": "root", "content": "x"}]},
               {"messages": [{"role": "user", "content": 5}]},
               {"messages": [{"role": "user", "content": "x" * (ai_proxy.MAX_CONTENT + 1)}]},
               {"messages": [{"role": "user", "content": "x"}] * (ai_proxy.MAX_MESSAGES + 1)},
               {"messages": [{"role": "user", "content": "x"}], "tools": [{"type": "function"}] * (ai_proxy.MAX_TOOLS + 1)},
               {"messages": [{"role": "user", "content": "x"}], "tools": [{"type": "code"}]},
               {"messages": [{"role": "user", "content": "x"}], "temperature": "hot"}]
        for req in bad:
            with self.assertRaises(AIError, msg=req) as cm:
                validate(req)
            self.assertEqual(cm.exception.status, 400)


class UsageTests(unittest.TestCase):
    def test_daily_cap_resets_and_give_back(self):
        u = AIUsage(Path(tempfile.mkdtemp()) / "usage.sqlite")
        self.assertEqual(u.take("a", 2, NOW), (True, 1))
        self.assertEqual(u.take("a", 2, NOW), (True, 0))
        self.assertEqual(u.take("a", 2, NOW), (False, 0))
        self.assertEqual(u.take("b", 2, NOW), (True, 1))
        u.give_back("a", NOW)
        self.assertEqual(u.take("a", 2, NOW), (True, 0))
        self.assertEqual(u.take("a", 2, NOW + 86400), (True, 1))
        self.assertEqual(u.take("x", 0, NOW), (False, 0))

    def test_from_env(self):
        tmp = Path(tempfile.mkdtemp()) / "usage.sqlite"
        self.assertIsNone(AIProxy.from_env(tmp, {}))
        self.assertIsNone(AIProxy.from_env(tmp, {"GTO_AI_KEY": "  "}))
        p = AIProxy.from_env(tmp, {"GTO_AI_KEY": KEY, "GTO_AI_PRO_DAILY": "5", "GTO_AI_MODEL": "m"})
        self.assertEqual((p.key, p.pro_daily, p.free_daily, p.model), (KEY, 5, 0, "m"))


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.up = Upstream()

        class H(server.Handler):
            viewer = FakeViewer()
            limiter = None
            billing = None
            ai = None

        cls.H = H
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.up.httpd.shutdown()

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.clock = Clock()
        self.logs = []
        self.H.billing = make_billing(self.tmp, self.clock)
        self.H.ai = AIProxy(KEY, AIUsage(Path(self.tmp) / "usage.sqlite"), endpoint=self.up.url,
                            model="deepseek-chat", max_tokens=1500, pro_daily=3, free_daily=0,
                            timeout=5, clock=self.clock, log=lambda *a, **_: self.logs.append(a[0]))
        self.up.requests.clear()
        self.up.reply = (200, REPLY)

    def call(self, path, body=None, headers=None, raw=None):
        data = raw if raw is not None else json.dumps(body or {}).encode()
        req = urllib.request.Request(self.base + path, data=data, method="POST",
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read()), r.headers
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read()), e.headers

    def token(self, txs=()):
        status, body, _ = self.call("/api/session", {"app_transaction": app_jws(), "transactions": list(txs)})
        self.assertEqual(status, 200, body)
        return body["token"]

    def ai(self, token=None, body=None, user=None):
        headers = {"X-Gto-Session": token} if token else {}
        if user:
            headers["X-Auth-User"] = user
        return self.call("/api/ai/chat", body or chat_body(), headers)

    def test_off_is_404(self):
        self.H.ai = None
        status, body, _ = self.ai(self.token([tx_jws()]))
        self.assertEqual((status, body["ok"]), (404, False))

    def test_needs_session(self):
        for token in (None, "garbage"):
            status, body, _ = self.ai(token)
            self.assertEqual((status, body["code"]), (403, "session_required"))
        self.assertEqual(self.up.requests, [])

    def test_free_user_gets_upgrade_402(self):
        status, body, _ = self.ai(self.token())
        self.assertEqual((status, body["code"], body["reason"]), (402, "pro_required", "upgrade"))
        self.assertEqual(self.up.requests, [])

    def test_free_daily_allowance_when_configured(self):
        self.H.ai.free_daily = 1
        token = self.token()
        self.assertEqual(self.ai(token)[0], 200)
        status, body, _ = self.ai(token)
        self.assertEqual((status, body["reason"]), (402, "upgrade"))

    def test_pro_passes_through_with_server_model_and_key(self):
        status, body, headers = self.ai(self.token([tx_jws()]), chat_body(model="deepseek-reasoner"))
        self.assertEqual((status, body), (200, REPLY))
        self.assertEqual(headers["X-Gto-AI-Left"], "2")
        sent = self.up.requests[0]
        self.assertEqual(sent["auth"], f"Bearer {KEY}")
        self.assertEqual((sent["body"]["model"], sent["body"]["max_tokens"], sent["body"]["stream"]),
                         ("deepseek-chat", 1500, False))
        self.assertEqual(sent["body"]["messages"][1]["content"], "问题 0")
        # 日志里没有对话内容，也没有密钥
        self.assertTrue(self.logs and all("问题" not in line and KEY not in line for line in self.logs), self.logs)

    def test_pro_daily_cap_is_429(self):
        token = self.token([tx_jws()])
        for _ in range(3):
            self.assertEqual(self.ai(token)[0], 200)
        status, body, _ = self.ai(token)
        self.assertEqual(status, 429, body)
        self.assertEqual(len(self.up.requests), 3)

    def test_upstream_errors_never_become_402_and_are_refunded(self):
        token = self.token([tx_jws()])
        for up_status, want in ((402, 503), (401, 503), (500, 503), (429, 429), (400, 502)):
            self.up.reply = (up_status, {"error": {"message": "Insufficient Balance"}})
            status, body, _ = self.ai(token)
            self.assertEqual((status, body["ok"]), (want, False), up_status)
            self.assertNotIn("code", body)
        self.up.reply = (200, b"not json")
        self.assertEqual(self.ai(token)[0], 502)
        self.up.reply = (200, {"choices": []})
        self.assertEqual(self.ai(token)[0], 502)
        # 出错的都退回了：三次额度还在
        self.up.reply = (200, REPLY)
        for _ in range(3):
            self.assertEqual(self.ai(token)[0], 200)

    def test_upstream_unreachable_is_504(self):
        self.H.ai.endpoint = "http://127.0.0.1:9/chat/completions"
        status, body, _ = self.ai(self.token([tx_jws()]))
        self.assertEqual(status, 504, body)

    def test_bad_request_and_size_cap(self):
        token = self.token([tx_jws()])
        status, _, _ = self.ai(token, {"messages": []})
        self.assertEqual(status, 400)
        status, body, _ = self.call("/api/ai/chat", raw=b"x" * (ai_proxy.MAX_BODY + 1),
                                    headers={"X-Gto-Session": token})
        self.assertEqual(status, 413, body)
        self.assertEqual(self.up.requests, [])

    def test_exempt_account_counts_as_pro(self):
        status, _, _ = self.ai(user="gto")
        self.assertEqual(status, 200)
        status, body, _ = self.ai(user="app")
        self.assertEqual((status, body["code"]), (403, "session_required"))

    def test_billing_off_allows_local(self):
        self.H.billing = None
        status, _, headers = self.ai()
        self.assertEqual((status, headers["X-Gto-AI-Left"]), (200, "2"))

    def test_legacy_sends_explicit_params_and_keeps_client_system_and_tools(self):
        self.assertEqual(self.ai(user="gto", body=chat_body(thinking={"type": "enabled"}, max_tokens=9))[0], 200)
        sent = self.up.requests[0]["body"]
        self.assertEqual(set(sent), {"messages", "tools", "temperature", "model", "thinking", "max_tokens", "stream"})
        self.assertEqual(sent["thinking"], {"type": "disabled"})
        self.assertEqual(sent["max_tokens"], 1500)
        self.assertEqual(sent["messages"][0], {"role": "system", "content": "你是助手"})
        self.assertEqual(sent["tools"], chat_body()["tools"])
        self.assertEqual(sent["temperature"], 0.2)

    def test_legacy_defaults_from_env(self):
        p = AIProxy.from_env(Path(self.tmp) / "u2.sqlite", {"GTO_AI_KEY": KEY})
        self.assertEqual((p.model, p.max_tokens, p.pro_daily), ("deepseek-flash", 2000, 300))
        self.assertEqual((p.pro_daily_questions, p.free_daily_questions, p.turn_calls), (40, 0, 6))
        self.assertEqual(p.registry.agents(), ["2"])


TURN = "6F9619FF-8B86-D011-B42D-00C04FC964FF"
TURN2 = "7a2c1d3e-0b4f-4c5d-9e6f-1a2b3c4d5e6f"
CONV = "3F2504E0-4F89-41D3-9A0C-0305E82C3301"


def agent_body(*extra, **kw):
    """App 发的报文。故意带上 system / tools / model 之类 —— agent 2 下都该被丢掉。"""
    msgs = [{"role": "system", "content": "CLIENT SYSTEM"}, {"role": "user", "content": "6人桌 UTG AJo 怎么打"},
            *extra]
    return {"messages": msgs, "tools": [{"type": "function", "function": {"name": "evil_tool"}}],
            "model": "deepseek-reasoner", "temperature": 1.4, "max_tokens": 99999,
            "thinking": {"type": "enabled"}, **kw}


PINNED = {"prompt": "coach-a", "pct": 100, "model": "deepseek-flash", "thinking": "disabled", "max_tokens": 2000,
          "temperature": 0.4}


def pinned_agent_dir(**variant):
    root = Path(tempfile.mkdtemp()) / "ai_agent"
    shutil.copytree(ai_agent_registry.DEFAULT_DIR, root)
    (root / "rollout.json").write_text(json.dumps({"2": [{**PINNED, **variant}]}))
    return root


class AgentHttpTests(unittest.TestCase):
    """带 X-Gto-Agent: 2 的 /api/ai/chat、/api/ai/feedback、GET /api/ai/agent/<n>。"""

    @classmethod
    def setUpClass(cls):
        cls.up = Upstream()

        class H(server.Handler):
            viewer = FakeViewer()
            limiter = None
            billing = None
            ai = None

        cls.H = H
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.up.httpd.shutdown()

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.clock = Clock()
        self.logs = []
        self.sink = []
        self.H.billing = make_billing(self.tmp, self.clock)
        # 真的 tools.json 和提示词，rollout 钉成一份（线上的 rollout.json 会改比例和模型，测试不跟着变）
        self.agent_dir = pinned_agent_dir()
        self.registry = Registry(self.agent_dir, log=lambda *a, **_: self.logs.append(a[0]))
        self.H.ai = AIProxy(KEY, AIUsage(Path(self.tmp) / "usage.sqlite"), endpoint=self.up.url,
                            model="deepseek-chat", max_tokens=1500, pro_daily=300, free_daily=0, timeout=5,
                            clock=self.clock, log=lambda *a, **_: self.logs.append(a[0]), registry=self.registry,
                            pro_daily_questions=3, free_daily_questions=0, turn_calls=3,
                            archive=type("Sink", (), {"submit": lambda _s, r: self.sink.append(r)})())
        self.up.requests.clear()
        self.up.reply = (200, REPLY)

    def request(self, method, path, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read()), r.headers
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read()), e.headers

    def token(self, txs=()):
        status, body, _ = self.request("POST", "/api/session", {"app_transaction": app_jws(), "transactions": list(txs)})
        self.assertEqual(status, 200, body)
        return body["token"]

    def ask(self, turn=TURN, body=None, token=None, user="gto", agent="2", locale="zh-Hans", **headers):
        h = {"X-Gto-Conversation": CONV}
        if agent is not None:
            h["X-Gto-Agent"] = agent
        if turn is not None:
            h["X-Gto-Turn"] = turn
        if locale is not None:
            h["X-Gto-Locale"] = locale
        if token:
            h["X-Gto-Session"] = token
        elif user:
            h["X-Auth-User"] = user
        h.update(headers)
        return self.request("POST", "/api/ai/chat", body or agent_body(), h)

    # —— 报文头 ——

    def test_unknown_agent_and_missing_turn_are_400_before_quota(self):
        for agent in ("3", "_doc", "two"):
            status, body, _ = self.ask(agent=agent)
            self.assertEqual((status, body["code"]), (400, "unknown_agent"), agent)
        for turn in (None, "", "not-a-uuid", TURN + "0"):
            status, body, _ = self.ask(turn=turn)
            self.assertEqual((status, body["code"]), (400, "turn_required"), turn)
        status, _, _ = self.ask(body={"messages": [{"role": "system", "content": "only system"}]})
        self.assertEqual(status, 400)
        self.assertEqual(self.up.requests, [])
        # 一个问题都没扣
        for t in (TURN, TURN2, "11111111-2222-3333-4444-555555555555"):
            self.assertEqual(self.ask(turn=t)[0], 200)

    def test_registry_unavailable_is_503(self):
        self.H.ai.registry = Registry(Path(self.tmp) / "nope", log=lambda *a, **_: None)
        status, body, _ = self.ask()
        self.assertEqual((status, body["code"]), (503, "agent_unavailable"))
        self.assertEqual(self.up.requests, [])

    # —— 注入 ——

    def test_server_injects_system_tools_and_params(self):
        status, body, headers = self.ask()
        self.assertEqual((status, body), (200, REPLY))
        sent = self.up.requests[0]["body"]
        v = self.registry.pick("2", "exempt:gto")
        self.assertEqual(set(sent), {"messages", "tools", "model", "thinking", "max_tokens", "temperature", "stream"})
        self.assertEqual(sent["messages"][0], {"role": "system", "content": with_locale(v.system, "zh-Hans")})
        self.assertTrue(sent["messages"][0]["content"].endswith("\nApp UI locale: zh-Hans"))
        self.assertEqual(sent["messages"][1:], [{"role": "user", "content": "6人桌 UTG AJo 怎么打"}])
        self.assertNotIn("CLIENT SYSTEM", json.dumps(sent, ensure_ascii=False))
        self.assertEqual(sent["tools"], v.tools)
        self.assertEqual((sent["model"], sent["thinking"], sent["max_tokens"], sent["temperature"], sent["stream"]),
                         ("deepseek-flash", {"type": "disabled"}, 2000, 0.4, False))
        self.assertEqual(headers["X-Gto-AI-Left"], "2")

    def test_invalid_or_missing_locale_is_en(self):
        self.H.ai.pro_daily_questions = 10
        for locale in (None, "zh_Hans", "zh Hans; x", "e"):
            self.up.requests.clear()
            self.assertEqual(self.ask(locale=locale, turn=str(uuid.uuid4()))[0], 200)
            self.assertTrue(self.up.requests[0]["body"]["messages"][0]["content"].endswith("App UI locale: en"))

    def test_thinking_enabled_variant(self):
        root = pinned_agent_dir(model="deepseek-v4-pro", thinking="enabled", reasoning_effort="low", max_tokens=6000)
        self.H.ai.registry = Registry(root, log=lambda *a, **_: None)
        self.assertEqual(self.ask()[0], 200)
        sent = self.up.requests[0]["body"]
        self.assertEqual(set(sent), {"messages", "tools", "model", "thinking", "max_tokens", "reasoning_effort",
                                     "stream"})
        self.assertEqual((sent["model"], sent["thinking"], sent["max_tokens"], sent["reasoning_effort"]),
                         ("deepseek-v4-pro", {"type": "enabled"}, 6000, "low"))

    def test_reasoning_content_round_trips(self):
        call = {"id": "c1", "type": "function", "function": {"name": "preflop_lookup", "arguments": "{}"}}
        body = agent_body({"role": "assistant", "content": "", "reasoning_content": "", "tool_calls": [call]},
                          {"role": "tool", "tool_call_id": "c1", "content": "{}", "reasoning_content": "drop me"},
                          {"role": "assistant", "content": "ok", "reasoning_content": "想了一下", "extra": 1},
                          {"role": "user", "content": "那 KQs 呢", "reasoning_content": None})
        self.assertEqual(self.ask(body=body)[0], 200)
        msgs = self.up.requests[0]["body"]["messages"]
        self.assertEqual(msgs[2], {"role": "assistant", "content": "", "reasoning_content": "", "tool_calls": [call]})
        self.assertEqual(msgs[3], {"role": "tool", "tool_call_id": "c1", "content": "{}"})
        self.assertEqual(msgs[4], {"role": "assistant", "content": "ok", "reasoning_content": "想了一下"})
        self.assertEqual(msgs[5], {"role": "user", "content": "那 KQs 呢"})
        too_long = agent_body({"role": "assistant", "content": "x", "reasoning_content": "x" * 64_001})
        self.assertEqual(self.ask(body=too_long, turn=TURN2)[0], 400)

    # —— 问题和调用次数（D7）——

    def test_question_counting_turn_budget_and_day_rollover(self):
        token = self.token([tx_jws()])
        # 同一个 turn：第一次扣一个问题，之后扣这个 turn 的调用（3 次含第一次）
        lefts = [self.ask(turn=TURN, token=token)[2]["X-Gto-AI-Left"] for _ in range(3)]
        self.assertEqual(lefts, ["2", "2", "2"])
        status, body, _ = self.ask(turn=TURN, token=token)
        self.assertEqual((status, body["code"], body["ok"]), (429, "turn_call_limit", False))
        # 再两个新问题 → 用完；第 4 个问题 429 daily_questions
        self.assertEqual(self.ask(turn=TURN2, token=token)[2]["X-Gto-AI-Left"], "1")
        t3 = "11111111-2222-3333-4444-555555555555"
        self.assertEqual(self.ask(turn=t3, token=token)[2]["X-Gto-AI-Left"], "0")
        status, body, _ = self.ask(turn="99999999-2222-3333-4444-555555555555", token=token)
        self.assertEqual((status, body["code"]), (429, "daily_questions"))
        # 已经见过的问题还能接着调（不看每日问题数）
        status, _, headers = self.ask(turn=t3, token=token)
        self.assertEqual((status, headers["X-Gto-AI-Left"]), (200, "0"))
        self.assertEqual(len(self.up.requests), 6)
        # 第二天：同一个 turn 重新算一个问题
        self.clock.now += 86400
        status, _, headers = self.ask(turn=TURN, token=self.token([tx_jws()]))
        self.assertEqual((status, headers["X-Gto-AI-Left"]), (200, "2"))

    def test_free_plan_is_402(self):
        status, body, _ = self.ask(token=self.token())
        self.assertEqual((status, body["code"], body["reason"]), (402, "pro_required", "upgrade"))
        self.H.ai.free_daily_questions = 1
        token = self.token()
        self.assertEqual(self.ask(token=token)[0], 200)
        status, body, _ = self.ask(token=token, turn=TURN2)
        self.assertEqual((status, body["code"]), (402, "pro_required"))

    def test_upstream_failure_refunds_call_and_first_question(self):
        # 第一次调用就失败：问题也退回
        for up_status in (500, 429, 400):
            self.up.reply = (up_status, {"error": {"message": "boom"}})
            status, body, _ = self.ask(turn=TURN)
            self.assertNotEqual(status, 200)
            self.assertNotIn("code", body)                     # 上游忙的 429 不带 code，和两种额度 429 区分开
        self.up.reply = (200, b"not json")
        self.assertEqual(self.ask(turn=TURN)[0], 502)
        self.H.ai.endpoint = "http://127.0.0.1:9/chat/completions"
        self.assertEqual(self.ask(turn=TURN)[0], 504)
        self.H.ai.endpoint = self.up.url
        self.up.reply = (200, REPLY)
        status, _, headers = self.ask(turn=TURN)
        self.assertEqual((status, headers["X-Gto-AI-Left"]), (200, "2"))   # 只扣了一个问题
        # 后面的调用失败：只退这次调用，问题不退
        self.up.reply = (500, {"error": {"message": "boom"}})
        self.assertEqual(self.ask(turn=TURN)[0], 503)
        self.up.reply = (200, REPLY)
        lefts = [self.ask(turn=TURN)[2].get("X-Gto-AI-Left") for _ in range(2)]
        self.assertEqual(lefts, ["2", "2"])                    # 3 次调用额度都还在：1 + 2
        self.assertEqual(self.ask(turn=TURN)[1]["code"], "turn_call_limit")
        self.assertEqual(self.ask(turn=TURN2)[2]["X-Gto-AI-Left"], "1")

    def test_archive_gets_agent_fields(self):
        self.assertEqual(self.ask()[0], 200)
        [r] = self.sink
        v = self.registry.pick("2", "exempt:gto")
        self.assertEqual((r["agent"], r["variant"], r["locale"], r["turn"], r["conversation"]),
                         ("2", v.name, "zh-Hans", TURN.lower(), CONV.lower()))
        self.assertEqual(r["system_prompt"], v.system)          # 不带 locale 那行
        self.assertEqual(r["prompt_hash"], v.prompt_sha256)
        self.assertIn("App UI locale: zh-Hans", r["check_sources"][0])

    # —— 反馈 ——

    def test_feedback(self):
        fb = {"conversation": CONV, "turn": TURN, "rating": -1, "reason": "数字不对"}
        status, body, _ = self.request("POST", "/api/ai/feedback", fb, {"X-Auth-User": "gto"})
        self.assertEqual((status, body), (200, {"ok": True}))
        [r] = self.sink
        self.assertEqual((r["kind"], r["atid"], r["conversation"], r["turn"], r["rating"], r["reason"]),
                         ("feedback", "exempt:gto", CONV.lower(), TURN.lower(), -1, "数字不对"))
        bad = [{**fb, "conversation": "x"}, {**fb, "turn": None}, {**fb, "rating": 2}, {**fb, "rating": True},
               {**fb, "rating": 1.0}, {**fb, "reason": "x" * 501}, {**fb, "reason": 5}]
        for b in bad:
            self.assertEqual(self.request("POST", "/api/ai/feedback", b, {"X-Auth-User": "gto"})[0], 400, b)
        status, body, _ = self.request("POST", "/api/ai/feedback", fb)
        self.assertEqual((status, body["code"]), (403, "session_required"))
        # 不计次数
        self.assertEqual(self.ask()[2]["X-Gto-AI-Left"], "2")
        # 存档关着也回 200
        self.H.ai.archive = None
        self.assertEqual(self.request("POST", "/api/ai/feedback", {**fb, "rating": 0}, {"X-Auth-User": "gto"})[0], 200)
        self.assertTrue(any("反馈" in t and "丢掉" in t for t in self.logs))

    # —— GET /api/ai/agent/<n> ——

    def test_get_agent(self):
        status, body, _ = self.request("GET", "/api/ai/agent/2", headers={"X-Auth-User": "gto"})
        self.assertEqual(status, 200, body)
        v = self.registry.pick("2", "exempt:gto")
        self.assertEqual(body, {"ok": True, "agent": "2", "variant": v.name, "prompt_sha256": v.prompt_sha256,
                                "system": v.system, "tools": v.tools,
                                "params": {"model": "deepseek-flash", "thinking": "disabled", "max_tokens": 2000,
                                           "temperature": 0.4}})
        self.assertNotIn("App UI locale:", body["system"].splitlines()[-1])
        # 直连按同一个拼法 == 代理发出去的
        self.assertEqual(self.ask()[0], 200)
        self.assertEqual(with_locale(body["system"], "zh-Hans"), self.up.requests[0]["body"]["messages"][0]["content"])
        self.assertEqual(self.request("GET", "/api/ai/agent/2?variant=coach-a", headers={"X-Auth-User": "gto"})[0], 200)
        status, body, _ = self.request("GET", "/api/ai/agent/2?variant=nope", headers={"X-Auth-User": "gto"})
        self.assertEqual((status, body["code"]), (400, "unknown_variant"))
        status, body, _ = self.request("GET", "/api/ai/agent/9", headers={"X-Auth-User": "gto"})
        self.assertEqual((status, body["code"]), (400, "unknown_agent"))
        status, body, _ = self.request("GET", "/api/ai/agent/2")
        self.assertEqual((status, body["code"]), (403, "session_required"))
        self.assertEqual(self.request("GET", "/api/ai/agent/2", headers={"X-Gto-Session": self.token()})[0], 200)
        self.H.ai = None
        self.assertEqual(self.request("GET", "/api/ai/agent/2", headers={"X-Auth-User": "gto"})[0], 404)


if __name__ == "__main__":
    unittest.main()
