"""AI 代理（ai_proxy.py + server.py 的 /api/ai/chat）的测试。只用标准库，不连 DeepSeek。

    python3 scripts/gto-viewer/test_ai_proxy.py
"""

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ai_proxy                                   # noqa: E402
import server                                     # noqa: E402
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
               {"messages": [{"role": "user", "content": "x"}], "tools": [{"type": "function"}] * 5},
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


if __name__ == "__main__":
    unittest.main()
