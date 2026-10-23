#!/usr/bin/env python3
"""付费的测试：token、免费额度、/api/session、查库关卡（402 / 403 / 豁免账号）。

不连 Apple：验证器换成假的（JWS 字符串 → 载荷），策略库换成假的 Viewer。
标准库就能跑；装了 requirements.txt 的话，还会测 AppleVerifier 的 Xcode 证书分支
和「不链到 Apple 根证书的签名验不过」。

    python3 scripts/gto-viewer/test_billing.py
"""

import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import billing                                    # noqa: E402
import server                                     # noqa: E402
from billing import Billing, SessionError, Usage  # noqa: E402

NOW = 1_800_000_000          # 2027-01-15 08:00 UTC
YEARLY = "dev.gtotrainer.lookup.pro.yearly"
MONTHLY = "dev.gtotrainer.lookup.pro.monthly"
LIFETIME = "dev.gtotrainer.lookup.pro.lifetime"


class FakeVerifier:
    """「JWS」就是 Apple 载荷的 JSON；以 bad: 开头的当签名不对。"""

    environments = ["Production", "Sandbox"]

    def app_transaction(self, jws):
        return self._open(jws)

    def transaction(self, jws):
        return self._open(jws)

    @staticmethod
    def _open(jws):
        if jws.startswith("bad:"):
            raise ValueError("签名不对")
        return json.loads(jws)


def app_jws(atid="atid-1", env="Production"):
    return json.dumps({"appTransactionId": atid, "bundleId": billing.BUNDLE_ID, "receiptType": env})


def tx_jws(product=YEARLY, expires=NOW + 30 * 86400, atid="atid-1", env="Production", **extra):
    payload = {"productId": product, "bundleId": billing.BUNDLE_ID, "environment": env,
               "appTransactionId": atid, **extra}
    if expires is not None:
        payload["expiresDate"] = expires * 1000      # Apple 给的是毫秒
    return json.dumps(payload)


class Clock:
    def __init__(self, now=NOW):
        self.now = now

    def __call__(self):
        return self.now


def make_billing(tmp, clock=None, **kw):
    return Billing("s3cret", FakeVerifier(), Usage(Path(tmp) / "usage.sqlite"),
                   clock=clock or Clock(), log=lambda *_: None, **kw)


class TokenTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.clock = Clock()
        self.b = make_billing(self.tmp, self.clock)

    def test_round_trip(self):
        claims = {"atid": "a", "plan": "pro", "pro_until": NOW + 100, "exp": NOW + 50}
        self.assertEqual(self.b.check_token(self.b.sign(claims)), claims)

    def test_expired(self):
        token = self.b.sign({"atid": "a", "plan": "free", "pro_until": None, "exp": NOW + 10})
        self.clock.now = NOW + 10
        self.assertIsNone(self.b.check_token(token))

    def test_tampered_and_foreign_secret(self):
        token = self.b.sign({"atid": "a", "plan": "free", "pro_until": None, "exp": NOW + 10})
        payload, mac = token.split(".")
        forged = billing._b64url(json.dumps({"atid": "a", "plan": "pro", "pro_until": None,
                                             "exp": NOW + 10}).encode())
        self.assertIsNone(self.b.check_token(forged + "." + mac))
        other = Billing("another", FakeVerifier(), self.b.usage, clock=self.clock)
        self.assertIsNone(other.check_token(token))      # 轮换密钥 → 旧 token 全部作废
        for junk in ("", "abc", "a.b.c", None, "....", payload + "."):
            self.assertIsNone(self.b.check_token(junk))


class UsageTests(unittest.TestCase):
    def setUp(self):
        self.u = Usage(Path(tempfile.mkdtemp()) / "usage.sqlite")

    def test_counts_new_spots_and_allows_seen_ones(self):
        self.assertEqual(self.u.charge("a", "S1H:2c3d4h", 3, NOW), (True, True, 2))
        self.assertEqual(self.u.charge("a", "S1H:2c3d4h", 3, NOW), (True, False, 2))  # 同一局面不再扣
        self.assertEqual(self.u.charge("a", "S2H:2c3d4h", 3, NOW), (True, True, 1))
        self.assertEqual(self.u.charge("a", "S1H:AcKdQh", 3, NOW), (True, True, 0))
        self.assertEqual(self.u.charge("a", "S1H:5c6d7h", 3, NOW), (False, False, 0))  # 满了
        self.assertEqual(self.u.charge("a", "S1H:2c3d4h", 3, NOW), (True, False, 0))   # 开过的照看
        self.assertEqual(self.u.charge("b", "S1H:5c6d7h", 3, NOW), (True, True, 2))    # 按人记
        self.assertEqual(self.u.count("a", NOW), 3)

    def test_resets_at_utc_midnight(self):
        before = billing.next_reset(NOW) - 1
        for spot in ("x", "y", "z"):
            self.u.charge("a", spot, 3, before)
        self.assertFalse(self.u.charge("a", "w", 3, before)[0])
        self.assertEqual(self.u.charge("a", "w", 3, before + 1), (True, True, 2))

    def test_refund(self):
        self.u.charge("a", "x", 3, NOW)
        self.u.refund("a", "x", NOW)
        self.assertEqual(self.u.count("a", NOW), 0)

    def test_prunes_rows_older_than_two_days(self):
        day = 86400
        self.u.charge("a", "old", 3, NOW - 3 * day)
        self.u.charge("a", "yesterday", 3, NOW - day)
        self.u.charge("b", "today", 3, NOW)            # 这次写入顺手删三天前那行
        db = self.u._db()
        rows = sorted(r[0] for r in db.execute("SELECT spot FROM usage"))
        db.close()
        self.assertEqual(rows, ["today", "yesterday"])


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.b = make_billing(tempfile.mkdtemp(), self.clock)

    def open(self, app=None, txs=()):
        return self.b.open_session({"app_transaction": app if app is not None else app_jws(),
                                    "transactions": list(txs)})

    def test_free_without_transactions(self):
        r = self.open()
        self.assertEqual((r["ok"], r["plan"], r["pro_until"], r["product_id"]), (True, "free", None, None))
        self.assertEqual(r["expires_at"], NOW + 24 * 3600)
        self.assertEqual(r["quota"], {"spots_per_day": 3, "spots_left": 3,
                                      "resets_at": billing.next_reset(NOW), "free_kp_prefix": "S1H.F"})
        claims = self.b.check_token(r["token"])
        self.assertEqual(claims, {"atid": "atid-1", "plan": "free", "pro_until": None, "exp": NOW + 86400})

    def test_spots_left_reflects_usage(self):
        self.b.usage.charge("atid-1", "S1H:2c3d4h", 3, NOW)
        self.assertEqual(self.open()["quota"]["spots_left"], 2)

    def test_subscription_token_capped_at_expiry(self):
        r = self.open(txs=[tx_jws(expires=NOW + 3600)])
        self.assertEqual((r["plan"], r["pro_until"], r["product_id"]), ("pro", NOW + 3600, YEARLY))
        self.assertEqual(r["expires_at"], NOW + 3600)
        self.assertEqual(r["quota"]["spots_per_day"], None)
        self.assertEqual(r["quota"]["spots_left"], None)

    def test_latest_subscription_wins_and_lifetime_beats_all(self):
        r = self.open(txs=[tx_jws(MONTHLY, NOW + 3600), tx_jws(YEARLY, NOW + 9 * 86400)])
        self.assertEqual((r["product_id"], r["pro_until"], r["expires_at"]), (YEARLY, NOW + 9 * 86400, NOW + 86400))
        r = self.open(txs=[tx_jws(YEARLY), tx_jws(LIFETIME, None), tx_jws(MONTHLY)])
        self.assertEqual((r["plan"], r["product_id"], r["pro_until"]), ("pro", LIFETIME, None))
        self.assertEqual(r["expires_at"], NOW + 86400)

    def test_invalid_transactions_are_skipped_not_fatal(self):
        bad = [
            "bad:not-signed",
            tx_jws(expires=NOW - 1),                                   # 过期
            tx_jws(revocationDate=(NOW - 5) * 1000),                   # 退款
            tx_jws(product="dev.gtotrainer.lookup.coins"),             # 不是 Pro 商品
            tx_jws(atid="someone-else"),                               # 别人的凭证
            tx_jws(atid=None),                                         # 没有 appTransactionId
            tx_jws(env="Sandbox"),                                     # 环境不一致
            json.dumps({"productId": YEARLY, "bundleId": "com.other.app", "environment": "Production",
                        "appTransactionId": "atid-1", "expiresDate": (NOW + 999) * 1000}),
            tx_jws(product=MONTHLY, expires=None),                     # 订阅却没有到期时间
            42,
        ]
        r = self.open(txs=bad)
        self.assertEqual((r["ok"], r["plan"]), (True, "free"))
        r = self.open(txs=bad + [tx_jws(MONTHLY, NOW + 60)])
        self.assertEqual((r["plan"], r["product_id"]), ("pro", MONTHLY))

    def test_sandbox_matches_sandbox(self):
        r = self.open(app=app_jws(env="Sandbox"), txs=[tx_jws(env="Sandbox")])
        self.assertEqual(r["plan"], "pro")

    def test_app_transaction_missing_or_bad(self):
        cases = [({"transactions": []}, 400, "app_transaction_required"),
                 ({"app_transaction": None, "transactions": []}, 400, "app_transaction_required"),
                 ({"app_transaction": "bad:x"}, 403, "app_transaction_invalid"),
                 ({"app_transaction": json.dumps({"bundleId": billing.BUNDLE_ID})}, 403, "app_transaction_invalid"),
                 ({"app_transaction": app_jws(), "transactions": "nope"}, 400, "bad_request"),
                 ([], 400, "bad_request")]
        for body, status, code in cases:
            with self.assertRaises(SessionError, msg=body) as ctx:
                self.b.open_session(body)
            self.assertEqual((ctx.exception.status, ctx.exception.code), (status, code))

    def test_from_env(self):
        self.assertIsNone(Billing.from_env("/nonexistent", env={}))


# --------------------------------------------------------------------------
# HTTP：真的起一个 ThreadingHTTPServer，库换成假的
# --------------------------------------------------------------------------

class FakeBackend:
    @staticmethod
    def canon_with_perm(flop):
        """够测试用的规范化：花色按出现顺序改名成 c d h s（同构的牌面落到同一个键）。"""
        order = []
        for i in range(1, len(flop), 2):
            if flop[i] not in order:
                order.append(flop[i])
        perm = {s: "cdhs"[i] for i, s in enumerate(order)}
        return "".join(flop[i] + perm[flop[i + 1]] for i in range(0, len(flop), 2)), perm


class FakeViewer:
    lib_dir = "/fake"
    B = FakeBackend()

    def __init__(self):
        self.lock = threading.Lock()

    def scenarios(self):
        return []

    def not_here(self):
        return []

    def _view(self, flop, scenario, *_):
        if scenario == "NOPE":
            raise ValueError(f"库里没有 {flop} 的 {scenario} 解")
        return {"ok": True, "flop": flop, "scenario": scenario}

    node_view = reach_view = combo_view = hand_view = explain = _view


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._drill = server.drill_items
        server.drill_items = lambda kp, tiers, n, exclude: {"ok": True, "kp": kp, "items": [], "available": 0}

        class H(server.Handler):
            viewer = FakeViewer()
            limiter = None
            billing = None

        cls.H = H
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        server.drill_items = cls._drill

    def setUp(self):
        self.clock = Clock()
        self.H.billing = make_billing(tempfile.mkdtemp(), self.clock)

    def call(self, path, body=None, headers=None, method="POST"):
        data = None if method == "GET" else json.dumps(body or {}).encode()
        req = urllib.request.Request(self.base + path, data=data, method=method,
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

    def node(self, token, flop="Ah7h2c", scenario="S1H", user=None):
        headers = {"X-Gto-Session": token} if token else {}
        if user:
            headers["X-Auth-User"] = user
        return self.call("/api/node", {"flop": flop, "scenario": scenario, "history": []}, headers)

    def test_scenarios_and_page_need_no_token(self):
        status, body, _ = self.call("/api/scenarios", method="GET")
        self.assertEqual((status, body["ok"]), (200, True))

    def test_missing_bad_or_expired_token_is_403(self):
        for token in (None, "garbage", self.H.billing.sign({"atid": "a", "plan": "pro", "pro_until": None,
                                                             "exp": NOW - 1})):
            status, body, _ = self.node(token)
            self.assertEqual((status, body["code"], body["ok"]), (403, "session_required", False))
        status, body, _ = self.call("/api/drill", {"kp": "S1H.F1"})
        self.assertEqual((status, body["code"]), (403, "session_required"))

    def test_free_daily_spots(self):
        token = self.token()
        for i, flop in enumerate(("Ah7h2c", "KsQs2d", "9c8c7d")):
            status, body, headers = self.node(token, flop)
            self.assertEqual(status, 200, body)
            self.assertEqual(headers["X-Gto-Spots-Left"], str(2 - i))
        # 换花色还是同一个局面；同局面里别的接口也不扣
        status, _, headers = self.node(token, "Ad7d2s")
        self.assertEqual((status, headers["X-Gto-Spots-Left"]), (200, "0"))
        status, _, _ = self.call("/api/reach", {"flop": "Ah7h2c", "scenario": "S1H"}, {"X-Gto-Session": token})
        self.assertEqual(status, 200)
        # 第四个新局面 → 402
        status, body, headers = self.node(token, "Ah7h2c", "S2H")
        self.assertEqual((status, body["code"], body["reason"]), (402, "pro_required", "daily_spots"))
        self.assertEqual(headers["X-Gto-Spots-Left"], "0")
        # 新的 UTC 日
        self.clock.now = billing.next_reset(NOW)
        status, _, headers = self.node(token, "Ah7h2c", "S2H")
        self.assertEqual((status, headers["X-Gto-Spots-Left"]), (200, "2"))

    def test_failed_query_does_not_burn_a_spot(self):
        token = self.token()
        status, _, _ = self.node(token, "Ah7h2c", "NOPE")
        self.assertEqual(status, 400)
        self.assertEqual(self.H.billing.usage.count("atid-1", NOW), 0)

    def test_malformed_spot_cannot_bypass_quota(self):
        token = self.token()
        for flop in ("Ah7h2c", "KsQs2d", "9c8c7d"):
            self.assertEqual(self.node(token, flop)[0], 200)
        # 额度用完之后，不成形的牌面 / 剧本不能绕过额度去查库
        for body in ({"flop": "Ah7h2cKs", "scenario": "S2H", "hand": "AA"},
                     {"flop": "Ah7h", "scenario": "S2H", "hand": "AA"},
                     {"flop": "5c4d3h", "hand": "AA"},
                     {"flop": "5c4d3h", "scenario": ["S2H"], "hand": "AA"}):
            status, body, _ = self.call("/api/combos", body, {"X-Gto-Session": token})
            self.assertEqual(status, 400, body)
        self.assertEqual(self.H.billing.usage.count("atid-1", NOW), 3)

    def test_pro_unlimited_and_no_quota_header(self):
        token = self.token([tx_jws()])
        for flop in ("Ah7h2c", "KsQs2d", "9c8c7d", "5c4d3h"):
            status, _, headers = self.node(token, flop)
            self.assertEqual(status, 200)
            self.assertIsNone(headers.get("X-Gto-Spots-Left"))
        status, _, _ = self.call("/api/drill", {"kp": "S2H.T1"}, {"X-Gto-Session": token})
        self.assertEqual(status, 200)

    def test_free_learn_level(self):
        token = self.token()
        status, _, _ = self.call("/api/drill", {"kp": "S1H.F1.cbet"}, {"X-Gto-Session": token})
        self.assertEqual(status, 200)
        for kp in ("S1H.T1.barrel", "S2H.F1", None):
            status, body, _ = self.call("/api/drill", {"kp": kp}, {"X-Gto-Session": token})
            self.assertEqual((status, body["code"], body["reason"]), (402, "pro_required", "learn_level"))

    def test_exempt_browser_account(self):
        for _ in range(5):
            status, _, _ = self.node(None, user="gto")
            self.assertEqual(status, 200)
        status, _, _ = self.call("/api/drill", {"kp": "S3H.R1"}, {"X-Auth-User": "gto"})
        self.assertEqual(status, 200)
        # 开发版的 app 账号也走 token
        status, body, _ = self.node(None, user="app")
        self.assertEqual((status, body["code"]), (403, "session_required"))

    def test_auth_user_only_trusted_from_local_peer(self):
        fake = SimpleNamespace(client_address=("10.0.0.7", 5555), headers={"X-Auth-User": "gto"})
        self.assertIsNone(server.Handler.auth_user(fake))
        fake.client_address = ("127.0.0.1", 5555)
        self.assertEqual(server.Handler.auth_user(fake), "gto")

    def test_session_errors_and_billing_off(self):
        status, body, _ = self.call("/api/session", {"app_transaction": None, "transactions": []})
        self.assertEqual((status, body["ok"], body["code"]), (400, False, "app_transaction_required"))
        status, body, _ = self.call("/api/session", {"app_transaction": "bad:sig", "transactions": []})
        self.assertEqual((status, body["code"]), (403, "app_transaction_invalid"))
        # 没开付费：/api/session 404（App 就不带 token），查库谁都不拦
        self.H.billing = None
        status, body, _ = self.call("/api/session", {"app_transaction": app_jws()})
        self.assertEqual(status, 404)
        status, _, headers = self.node(None)
        self.assertEqual(status, 200)
        self.assertIsNone(headers.get("X-Gto-Spots-Left"))


# --------------------------------------------------------------------------
# AppleVerifier：要装了 requirements.txt 才测
# --------------------------------------------------------------------------

try:
    import jwt                                                          # noqa: F401
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID
    import appstoreserverlibrary                                        # noqa: F401
    HAVE_LIB = True
except ImportError:
    HAVE_LIB = False


def self_signed(name):
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(datetime_utc(NOW - 86400 * 365)).not_valid_after(datetime_utc(NOW + 86400 * 365))
            .sign(key, hashes.SHA256()))
    return key, cert


def datetime_utc(ts):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(ts, timezone.utc)


@unittest.skipUnless(HAVE_LIB, "没装 app-store-server-library（pip install -r requirements.txt）")
class AppleVerifierTests(unittest.TestCase):
    def setUp(self):
        self.key, cert = self_signed("StoreKit Testing in Xcode")
        self.cert_path = Path(tempfile.mkdtemp()) / "StoreKitTestCertificate.cer"
        self.cert_path.write_bytes(cert.public_bytes(serialization.Encoding.DER))
        x5c = [__import__("base64").b64encode(cert.public_bytes(serialization.Encoding.DER)).decode()]
        self.sign = lambda payload, key=self.key: jwt.encode(payload, key, algorithm="ES256",
                                                             headers={"x5c": x5c})

    def test_xcode_signed_needs_the_flag_and_the_right_key(self):
        app = {"appTransactionId": "x1", "bundleId": billing.BUNDLE_ID, "receiptType": "Xcode"}
        tx = {"productId": YEARLY, "bundleId": billing.BUNDLE_ID, "environment": "Xcode",
              "appTransactionId": "x1", "expiresDate": (int(time.time()) + 3600) * 1000}
        plain = billing.AppleVerifier()
        with self.assertRaises(ValueError):
            plain.app_transaction(self.sign(app))                       # 没开 --trust-xcode-storekit
        v = billing.AppleVerifier(xcode_cert=self.cert_path)
        self.assertEqual(v.app_transaction(self.sign(app))["appTransactionId"], "x1")
        self.assertEqual(v.transaction(self.sign(tx))["productId"], YEARLY)
        other, _ = self_signed("someone else")
        with self.assertRaises(Exception):
            v.app_transaction(self.sign(app, other))                    # 别的钥匙签的
        with self.assertRaises(ValueError):
            v.app_transaction(self.sign({**app, "bundleId": "com.other"}))
        # 端到端：Xcode 签的整套凭证换出 Pro
        b = Billing("k", v, Usage(Path(tempfile.mkdtemp()) / "u.sqlite"), log=lambda *_: None)
        r = b.open_session({"app_transaction": self.sign(app), "transactions": [self.sign(tx)]})
        self.assertEqual(r["plan"], "pro")

    def test_not_chained_to_apple_root_is_rejected(self):
        v = billing.AppleVerifier(app_apple_id=123)
        self.assertEqual(v.environments, ["Production", "Sandbox"])
        for env in ("Production", "Sandbox"):
            forged = self.sign({"appTransactionId": "x", "bundleId": billing.BUNDLE_ID, "receiptType": env,
                                "appAppleId": 123})
            with self.assertRaises(Exception):
                v.app_transaction(forged)
        with self.assertRaises(ValueError):                             # 不认的环境
            v.transaction(self.sign({"environment": "LocalTesting"}))

    def test_production_needs_app_apple_id(self):
        self.assertEqual(billing.AppleVerifier().environments, ["Sandbox"])


if __name__ == "__main__":
    unittest.main()
