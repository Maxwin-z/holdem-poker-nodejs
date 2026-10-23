#!/usr/bin/env python3
"""付费：谁是 Pro、免费用户今天还剩几个翻后局面。

设计见 gto-trainer 的 `apple/GtoLookup/DESIGN.md` §9.3–§9.4。一句话：

    App ──（AppTransaction 的 JWS + 当前权益的 JWS）──► POST /api/session
        ◄── token（HMAC，≤ 24 小时）+ 今天的额度
    之后每个查库请求带 `X-Gto-Session: <token>`，服务器验 token 就知道免费还是 Pro，不查库。

Caddy 上的版本账号（Basic Auth）只证明「是我们的 App 在连」—— 密码拆包就拿得到；
token 才说明这个 Apple 账号付没付钱，所以放不放行以这里为准，App 里的判断只管显示。

用户身份是 `appTransactionId`：Apple 给「一个 Apple 账号 × 本 App」的固定 ID，换设备、
重装都不变，没买过东西也有。免费额度按它记。

Apple 签名用官方的 `app-store-server-library` 验（`requirements.txt`），**只在开了付费时
才导入** —— 没设 `GTO_SESSION_SECRET` 的时候（比如本机 `npm run gto:viewer`），这个
文件只用到标准库，不装依赖也能跑。
"""

import base64
import hashlib
import hmac
import json
import os
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent

BUNDLE_ID = "dev.gtotrainer.lookup"
# §9.2 的商品表。有效的订阅或终身买断，任一个就算 Pro
PRO_PRODUCTS = frozenset({
    "dev.gtotrainer.lookup.pro.yearly",
    "dev.gtotrainer.lookup.pro.monthly",
    "dev.gtotrainer.lookup.pro.lifetime",
})
LIFETIME = "dev.gtotrainer.lookup.pro.lifetime"

TOKEN_TTL = 24 * 3600
MAX_TRANSACTIONS = 32      # 一个人的当前权益顶多几笔；再多就是乱塞
DAY = 24 * 3600


def _log(line):
    """日志里只写原因，不写 JWS 和 token。"""
    print(line, flush=True)


class SessionError(Exception):
    """换 token 失败。`status` / `code` 原样回给 App（它只认 200 和 404，别的一律当「换不到」）。"""

    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


# --------------------------------------------------------------------------
# JWS
# --------------------------------------------------------------------------

def _b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64url(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def peek(jws):
    """**没验签**的 JWS 载荷。只拿来挑用哪个验证器，挑完必须过签名验证。"""
    try:
        payload = json.loads(_unb64url(jws.split(".")[1]))
    except Exception:
        return {}
    return payload if isinstance(payload, dict) else {}


class AppleVerifier:
    """验 App Store 签的 JWS，验过之后返回载荷（dict，字段名照 Apple 原样）。

    正式和沙盒各一个 `SignedDataVerifier`，按载荷里的环境挑（App 审核、TestFlight 的购买
    都在沙盒）。挑的时候看的是没验签的字段，但库在验完签之后会再核一遍环境，所以填假环境
    只会验不过。正式环境要 App 的数字 Apple ID（库的要求），没配就只认沙盒。

    `xcode_cert`：本机测试用（`server.py --trust-xcode-storekit`）。Xcode 的 StoreKit 测试签的
    JWS 不链到 Apple 根证书，库对 Xcode 环境是**直接跳过验签**的，所以这里不走库，自己拿
    导出的证书公钥验 ES256 签名。线上绝不能开。

    不开在线检查（OCSP）：那样每次换 token 都要从 VPS 去问 Apple，慢且多一个失败点；
    证书链照样逐级验到根证书，时间点取 JWS 的签名时刻。
    """

    def __init__(self, bundle_id=BUNDLE_ID, app_apple_id=None, root_dir=HERE / "certs",
                 xcode_cert=None):
        import jwt                                                         # PyJWT，库的依赖
        from appstoreserverlibrary.models.Environment import Environment
        from appstoreserverlibrary.signed_data_verifier import SignedDataVerifier

        roots = [p.read_bytes() for p in sorted(Path(root_dir).glob("*.cer"))]
        if not roots:
            raise RuntimeError(f"{root_dir} 里没有 Apple 根证书（AppleRootCA-G3.cer）")
        self._jwt = jwt
        self.bundle_id = bundle_id
        self._verifiers = {"Sandbox": SignedDataVerifier(roots, False, Environment.SANDBOX, bundle_id)}
        if app_apple_id:
            self._verifiers["Production"] = SignedDataVerifier(
                roots, False, Environment.PRODUCTION, bundle_id, int(app_apple_id))
        self._xcode_key = None
        if xcode_cert:
            from cryptography import x509
            raw = Path(xcode_cert).read_bytes()
            cert = (x509.load_pem_x509_certificate(raw) if raw.lstrip().startswith(b"-----")
                    else x509.load_der_x509_certificate(raw))
            self._xcode_key = cert.public_key()

    @property
    def environments(self):
        return sorted(self._verifiers) + (["Xcode"] if self._xcode_key else [])

    def app_transaction(self, jws):
        payload = peek(jws)
        return self._verify(jws, payload.get("receiptType") or payload.get("environment"), True)

    def transaction(self, jws):
        return self._verify(jws, peek(jws).get("environment"), False)

    def _verify(self, jws, env, is_app):
        if env == "Xcode":
            if self._xcode_key is None:
                raise ValueError("Xcode 本地测试签的凭证，服务器没开 --trust-xcode-storekit")
            payload = self._jwt.decode(jws, self._xcode_key, algorithms=["ES256"])
            got = (payload.get("receiptType") or payload.get("environment") if is_app
                   else payload.get("environment"))
            if got != "Xcode":
                raise ValueError("环境不是 Xcode")
            if payload.get("bundleId") != self.bundle_id:
                raise ValueError(f"bundleId 不对：{payload.get('bundleId')}")
            return payload
        verifier = self._verifiers.get(env)
        if verifier is None:
            raise ValueError(f"不认这个环境：{env!r}（认 {', '.join(self.environments)}）")
        # 库验完签名、bundleId、环境（正式环境还有 appAppleId）之后返回它的模型对象；
        # 这里要的是 Apple 的原始字段（模型认不得的新字段会被丢掉），签名已经验过，
        # 同一串字节直接解出来就是可信的。
        if is_app:
            verifier.verify_and_decode_app_transaction(jws)
        else:
            verifier.verify_and_decode_signed_transaction(jws)
        return self._jwt.decode(jws, options={"verify_signature": False})


# --------------------------------------------------------------------------
# 免费额度
# --------------------------------------------------------------------------

def utc_day(now):
    return datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%d")


def next_reset(now):
    """下一个 UTC 零点（Unix 秒）—— 额度按 UTC 日算，付费页写清本地几点重置。"""
    return (int(now) // DAY + 1) * DAY


class Usage:
    """免费用户每天开过哪些翻后局面：`usage.sqlite`，主键 `(atid, day, spot)`。

    只有当天的行有用。VPS 磁盘紧，每次写入顺手删掉两天前的，表的大小只跟日活有关。
    每次调用开一个连接（同 `drill_items`），一把锁让「查 → 记」不被并发请求插队。
    """

    def __init__(self, path):
        self.path = str(path)
        self.lock = threading.Lock()
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS usage ("
                       " atid TEXT NOT NULL, day TEXT NOT NULL, spot TEXT NOT NULL, at INTEGER NOT NULL,"
                       " PRIMARY KEY (atid, day, spot)) WITHOUT ROWID")

    def _db(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.execute("PRAGMA journal_mode=WAL")
        return db

    def count(self, atid, now):
        db = self._db()
        try:
            return db.execute("SELECT COUNT(*) FROM usage WHERE atid = ? AND day = ?",
                              (atid, utc_day(now))).fetchone()[0]
        finally:
            db.close()

    def charge(self, atid, spot, limit, now):
        """开一个局面。返回 (放不放行, 这次是不是新记的一笔, 今天还剩几个)。

        今天开过的局面随便看；新局面在没满之前记一笔放行，满了不放。
        """
        day = utc_day(now)
        with self.lock:
            db = self._db()
            try:
                with db:
                    seen = db.execute("SELECT 1 FROM usage WHERE atid = ? AND day = ? AND spot = ?",
                                      (atid, day, spot)).fetchone()
                    used = db.execute("SELECT COUNT(*) FROM usage WHERE atid = ? AND day = ?",
                                      (atid, day)).fetchone()[0]
                    if seen:
                        return True, False, max(0, limit - used)
                    if used >= limit:
                        return False, False, 0
                    db.execute("INSERT INTO usage (atid, day, spot, at) VALUES (?, ?, ?, ?)",
                               (atid, day, spot, int(now)))
                    db.execute("DELETE FROM usage WHERE day < ?",
                               (utc_day(now - DAY),))   # 只留今天和昨天
                    return True, True, max(0, limit - used - 1)
            finally:
                db.close()

    def refund(self, atid, spot, now):
        """查询本身出错（牌面不对、库里没有这个面）：刚记的那一笔不算。"""
        with self.lock:
            db = self._db()
            try:
                with db:
                    db.execute("DELETE FROM usage WHERE atid = ? AND day = ? AND spot = ?",
                               (atid, utc_day(now), spot))
            finally:
                db.close()


# --------------------------------------------------------------------------
# token 与换取
# --------------------------------------------------------------------------

class Billing:
    """付费的全部判断。`verifier` 要有 `app_transaction(jws)` / `transaction(jws)` 两个方法
    （验过签返回载荷 dict，验不过抛异常）—— 线上是 `AppleVerifier`，测试里换成假的。"""

    def __init__(self, secret, verifier, usage, free_spots=3, free_kp_prefix="S1H.F",
                 exempt=("gto",), bundle_id=BUNDLE_ID, clock=time.time, log=_log):
        if not secret:
            raise ValueError("GTO_SESSION_SECRET 是空的")
        self.secret = secret.encode() if isinstance(secret, str) else secret
        self.verifier, self.usage = verifier, usage
        self.free_spots, self.free_kp_prefix = int(free_spots), free_kp_prefix
        self.exempt = frozenset(exempt)
        self.bundle_id = bundle_id
        self.clock, self.log = clock, log

    @classmethod
    def from_env(cls, usage_db, xcode_cert=None, env=os.environ):
        """线上的配置都在环境变量里（systemd 的 EnvironmentFile=/opt/gto-viewer/billing.env）。
        没设 `GTO_SESSION_SECRET` 返回 None：付费关，`/api/session` 回 404，App 当旧服务端。"""
        secret = env.get("GTO_SESSION_SECRET", "")
        if not secret:
            return None
        bundle_id = env.get("GTO_BUNDLE_ID", BUNDLE_ID)
        verifier = AppleVerifier(bundle_id, env.get("GTO_APP_APPLE_ID") or None, xcode_cert=xcode_cert)
        exempt = [u.strip() for u in env.get("GTO_SESSION_EXEMPT", "gto").split(",") if u.strip()]
        return cls(secret, verifier, Usage(usage_db),
                   free_spots=int(env.get("GTO_FREE_SPOTS", "3")),
                   free_kp_prefix=env.get("GTO_FREE_KP_PREFIX", "S1H.F"),
                   exempt=exempt, bundle_id=bundle_id)

    # ---- token ----

    def _mac(self, payload):
        return _b64url(hmac.new(self.secret, payload.encode(), hashlib.sha256).digest())

    def sign(self, claims):
        payload = _b64url(json.dumps(claims, sort_keys=True, separators=(",", ":")).encode())
        return payload + "." + self._mac(payload)

    def check_token(self, token):
        """验 token：签名对、没过期 → claims；否则 None。不查库。"""
        if not token or not isinstance(token, str) or token.count(".") != 1:
            return None
        payload, mac = token.split(".")
        if not hmac.compare_digest(mac, self._mac(payload)):
            return None
        try:
            claims = json.loads(_unb64url(payload))
        except Exception:
            return None
        if not isinstance(claims, dict) or not isinstance(claims.get("exp"), int):
            return None
        if claims["exp"] <= self.clock() or claims.get("plan") not in ("free", "pro") or not claims.get("atid"):
            return None
        return claims

    def is_exempt(self, user):
        return bool(user) and user in self.exempt

    # ---- 额度 ----

    def quota(self, atid, plan, now):
        free = plan == "free"
        return {
            "spots_per_day": self.free_spots if free else None,
            "spots_left": max(0, self.free_spots - self.usage.count(atid, now)) if free else None,
            "resets_at": next_reset(now),
            "free_kp_prefix": self.free_kp_prefix,
        }

    def charge(self, claims, spot):
        return self.usage.charge(claims["atid"], spot, self.free_spots, self.clock())

    def refund(self, claims, spot):
        self.usage.refund(claims["atid"], spot, self.clock())

    def learn_allowed(self, claims, kp):
        return claims["plan"] == "pro" or (isinstance(kp, str) and kp.startswith(self.free_kp_prefix))

    # ---- /api/session ----

    def open_session(self, req):
        """Apple 签名 → token。AppTransaction 验不过就整个拒掉（App 显示「没法确认 App Store 账号」）；
        某一笔交易不算数只是跳过它 —— 不能因为一份过期的旧凭证把人连免费都降掉。"""
        now = int(self.clock())
        if not isinstance(req, dict):
            raise SessionError(400, "bad_request", "报文要是 JSON 对象")
        app_jws, txs = req.get("app_transaction"), req.get("transactions") or []
        if not isinstance(app_jws, str) or not app_jws:
            raise SessionError(400, "app_transaction_required",
                               "没有收到 App Store 的账号凭证（AppTransaction），没法确认你的 App Store 账号")
        if not isinstance(txs, list) or len(txs) > MAX_TRANSACTIONS:
            raise SessionError(400, "bad_request", "transactions 要是 JWS 列表")
        try:
            app = self.verifier.app_transaction(app_jws)
        except Exception as e:
            self.log(f"session: AppTransaction 验不过 {type(e).__name__}: {e}")
            raise SessionError(403, "app_transaction_invalid", "没法向 App Store 确认你的账号")
        atid = app.get("appTransactionId")
        if not atid:
            self.log("session: AppTransaction 里没有 appTransactionId")
            raise SessionError(403, "app_transaction_invalid",
                               "App Store 的账号凭证里没有 appTransactionId，没法确认你的账号")
        atid = str(atid)
        env = app.get("receiptType") or app.get("environment")

        plan, pro_until, product = "free", None, None
        lifetime = False
        for jws in txs:
            if not isinstance(jws, str):
                continue
            try:
                tx = self.verifier.transaction(jws)
            except Exception as e:
                self.log(f"session: 跳过一笔验不过的交易 {type(e).__name__}: {e}")
                continue
            why = self._reject(tx, atid, env, now)
            if why:
                self.log(f"session: 跳过交易 {tx.get('productId')}：{why}")
                continue
            plan = "pro"
            if tx["productId"] == LIFETIME:
                lifetime, pro_until, product = True, None, tx["productId"]
            elif not lifetime:
                until = int(tx["expiresDate"]) // 1000
                if pro_until is None or until > pro_until:
                    pro_until, product = until, tx["productId"]

        exp = now + TOKEN_TTL if pro_until is None else min(now + TOKEN_TTL, pro_until)
        token = self.sign({"atid": atid, "plan": plan, "pro_until": pro_until, "exp": exp})
        return {"ok": True, "token": token, "expires_at": exp, "plan": plan,
                "pro_until": pro_until, "product_id": product,
                "quota": self.quota(atid, plan, now)}

    def _reject(self, tx, atid, env, now):
        """这笔交易为什么不算 Pro；算就返回 None。"""
        if tx.get("bundleId") != self.bundle_id:
            return f"bundleId 不对（{tx.get('bundleId')}）"
        product = tx.get("productId")
        if product not in PRO_PRODUCTS:
            return "不是 Pro 商品"
        if tx.get("revocationDate"):
            return "已退款 / 撤销"
        if tx.get("environment") != env:
            return f"环境 {tx.get('environment')} 和 AppTransaction 的 {env} 不一致"
        # 防止拿别人的凭证来用：交易必须属于这个 Apple 账号 × 本 App
        if not tx.get("appTransactionId"):
            return "交易里没有 appTransactionId，没法确认是这个账号买的"
        if str(tx["appTransactionId"]) != atid:
            return "不是这个账号的交易"
        if product != LIFETIME:
            expires = tx.get("expiresDate")
            if expires is None:
                return "订阅没有到期时间"
            if int(expires) // 1000 <= now:
                return "订阅已过期"
        return None
