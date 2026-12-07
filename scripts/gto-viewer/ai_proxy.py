"""AI 问答的代理：POST /api/ai/chat。

iOS App（gto-trainer apple/GtoLookup/GtoLookup/AI/LLMClient.swift）把 chat completions 的
{messages, tools, temperature} 发过来，这里补上模型名和密钥转给 DeepSeek，原样回响应体。
密钥只在服务器上（billing.env 里的 GTO_AI_KEY），App 里不带。

- 谁能用：付费开着时要 X-Gto-Session。Pro 每天最多 GTO_AI_PRO_DAILY 次模型调用（防刷、控成本）；
  免费用户每天 GTO_AI_FREE_DAILY 次，默认 0 = 不给用，回 402 让 App 弹付费页。
  （免费送积分 / 钻石的方案还没定，定了改这个数或换成积分扣减。）
- 计数是「模型调用」次数：一个问题通常 2～3 次（抽字段 → 查表 → 解释）。上游出错的那次退回。
- 日志不带内容：只记 atid 前缀、状态码、耗时、token 数。
- 会话内容另存 MySQL（ai_archive.py，配了 GTO_MYSQL_* 才开）：每次调到了上游就记一行，
  后台线程写，写不进去也不影响回复和次数。
- 上游自己的 402（DeepSeek 余额不足）绝不能原样回给 App —— App 把 402 当成「要升级」弹付费页。
  一律换成 503。

只用标准库（存档要 pymysql，只在配了库时导入）。
"""

import json
import sqlite3
import threading
import time
import urllib.error
import urllib.request

import ai_archive

DEEPSEEK = "https://api.deepseek.com/chat/completions"
ROLES = {"system", "user", "assistant", "tool"}
MAX_BODY = 256 * 1024          # 一段会话的上下文，正常几 KB 到几十 KB
MAX_MESSAGES = 80
MAX_TOOLS = 4
MAX_CONTENT = 16_000           # 单条消息的字数
DAY = 86400


def utc_day(now):
    return time.strftime("%Y-%m-%d", time.gmtime(now))


class AIError(Exception):
    def __init__(self, status, body):
        super().__init__(body.get("error"))
        self.status, self.body = status, body


def _bad(message):
    return AIError(400, {"ok": False, "error": message})


def validate(req):
    """App 发来的报文 → 要转给上游的报文。模型名、max_tokens 由服务器定，App 传了也不认。"""
    messages = req.get("messages")
    if not isinstance(messages, list) or not 1 <= len(messages) <= MAX_MESSAGES:
        raise _bad(f"messages 要是 1～{MAX_MESSAGES} 条的数组")
    for m in messages:
        if not isinstance(m, dict) or m.get("role") not in ROLES:
            raise _bad("每条消息要有 role（system / user / assistant / tool）")
        content = m.get("content")
        if content is not None and (not isinstance(content, str) or len(content) > MAX_CONTENT):
            raise _bad(f"content 要是不超过 {MAX_CONTENT} 字的字符串")
        calls = m.get("tool_calls")
        if calls is not None and (not isinstance(calls, list) or len(calls) > 8):
            raise _bad("tool_calls 不对")
    out = {"messages": [{k: m[k] for k in ("role", "content", "tool_calls", "tool_call_id", "name") if k in m}
                        for m in messages]}
    tools = req.get("tools")
    if tools is not None:
        if (not isinstance(tools, list) or len(tools) > MAX_TOOLS
                or not all(isinstance(t, dict) and t.get("type") == "function" for t in tools)):
            raise _bad(f"tools 最多 {MAX_TOOLS} 个 function")
        out["tools"] = tools
    temperature = req.get("temperature", 0.3)
    if not isinstance(temperature, (int, float)):
        raise _bad("temperature 要是数字")
    out["temperature"] = max(0.0, min(1.5, float(temperature)))
    return out


class AIUsage:
    """每个 App Store 账号每天调了几次模型：和免费额度同一个 usage.sqlite，另一张表。"""

    def __init__(self, path):
        self.path = str(path)
        self.lock = threading.Lock()
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS ai_usage ("
                       " atid TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL,"
                       " PRIMARY KEY (atid, day)) WITHOUT ROWID")

    def _db(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.execute("PRAGMA journal_mode=WAL")
        return db

    def take(self, atid, limit, now):
        """记一次。返回 (放不放行, 今天还剩几次)。"""
        day = utc_day(now)
        with self.lock:
            db = self._db()
            try:
                with db:
                    row = db.execute("SELECT n FROM ai_usage WHERE atid = ? AND day = ?", (atid, day)).fetchone()
                    used = row[0] if row else 0
                    if used >= limit:
                        return False, 0
                    db.execute("INSERT INTO ai_usage (atid, day, n) VALUES (?, ?, 1)"
                               " ON CONFLICT (atid, day) DO UPDATE SET n = n + 1", (atid, day))
                    db.execute("DELETE FROM ai_usage WHERE day < ?", (utc_day(now - DAY),))
                    return True, limit - used - 1
            finally:
                db.close()

    def give_back(self, atid, now):
        with self.lock:
            db = self._db()
            try:
                with db:
                    db.execute("UPDATE ai_usage SET n = MAX(0, n - 1) WHERE atid = ? AND day = ?",
                               (atid, utc_day(now)))
            finally:
                db.close()


def post_json(url, payload, headers, timeout):
    """发一个 POST，返回 (状态码, 响应体 bytes)。连不上 / 超时抛 OSError。"""
    req = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode(), method="POST",
                                 headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


class AIProxy:
    def __init__(self, key, usage, endpoint=DEEPSEEK, model="deepseek-chat", max_tokens=1500,
                 pro_daily=300, free_daily=0, timeout=60, clock=time.time, send=post_json, log=print,
                 archive=None):
        if not key:
            raise ValueError("GTO_AI_KEY 是空的")
        self.key, self.usage = key, usage
        self.endpoint, self.model, self.max_tokens = endpoint, model, int(max_tokens)
        self.pro_daily, self.free_daily = int(pro_daily), int(free_daily)
        self.timeout, self.clock, self.send, self.log = timeout, clock, send, log
        # ai_archive.Archive（有 submit(record)）；None = 不存档
        self.archive = archive

    @classmethod
    def from_env(cls, usage_db, env):
        """没设 GTO_AI_KEY 返回 None：/api/ai/chat 回 404，App 显示「AI 服务还没开」。"""
        key = env.get("GTO_AI_KEY", "").strip()
        if not key:
            return None
        return cls(key, AIUsage(usage_db),
                   endpoint=env.get("GTO_AI_ENDPOINT", DEEPSEEK),
                   model=env.get("GTO_AI_MODEL", "deepseek-chat"),
                   max_tokens=int(env.get("GTO_AI_MAX_TOKENS", "1500")),
                   pro_daily=int(env.get("GTO_AI_PRO_DAILY", "300")),
                   free_daily=int(env.get("GTO_AI_FREE_DAILY", "0")),
                   timeout=float(env.get("GTO_AI_TIMEOUT", "60")))

    def limit_for(self, plan):
        return self.pro_daily if plan == "pro" else self.free_daily

    def chat(self, req, atid, plan, conversation=None):
        """一次模型调用。返回 (响应体 bytes, 额外响应头)；拦下或上游出错抛 AIError。

        atid / plan：付费关着（本机开发）时是 ("local", "pro")；豁免账号是 ("exempt:<用户>", "pro")。
        conversation：App 带的会话 ID（X-Gto-Conversation），只给存档用。
        """
        payload = validate(req)
        payload.update(model=self.model, max_tokens=self.max_tokens, stream=False)
        limit = self.limit_for(plan)
        now = self.clock()
        allowed, left = self.usage.take(atid, limit, now)
        if not allowed:
            if plan != "pro":
                # reason 用 App 认识的 upgrade（PaywallReason）；积分方案定了以后换成专门的 reason
                raise AIError(402, {"ok": False, "code": "pro_required", "reason": "upgrade",
                                    "error": "AI 问答是 Pro 功能" if limit == 0 else f"今天的 {limit} 次免费 AI 问答用完了"})
            raise AIError(429, {"ok": False, "error": f"今天的 AI 问答次数到上限了（{limit} 次），明天再来"})

        started = time.monotonic()
        try:
            status, body = self.send(self.endpoint, payload, {"Authorization": f"Bearer {self.key}"}, self.timeout)
        except OSError as e:
            self.usage.give_back(atid, now)
            self._log(atid, "net", started, None, type(e).__name__)
            self._archive(payload, None, atid, plan, conversation, "net", started)
            raise AIError(504, {"ok": False, "error": "AI 服务没响应，请稍后再试"})

        usage = None
        if status == 200:
            try:
                parsed = json.loads(body)
                usage = parsed.get("usage") or {}
                if not parsed.get("choices"):
                    raise ValueError("没有 choices")
            except Exception:
                self.usage.give_back(atid, now)
                self._log(atid, 200, started, None, "bad-json")
                self._archive(payload, None, atid, plan, conversation, "bad-json", started)
                raise AIError(502, {"ok": False, "error": "AI 服务回的内容不对，请稍后再试"})
            self._log(atid, 200, started, usage)
            self._archive(payload, parsed, atid, plan, conversation, 200, started)
            return body, [("X-Gto-AI-Left", str(left))]

        self.usage.give_back(atid, now)
        self._log(atid, status, started, None, _upstream_error(body))
        self._archive(payload, None, atid, plan, conversation, status, started)
        if status == 429:
            raise AIError(429, {"ok": False, "error": "AI 服务繁忙，请稍后再试"})
        if status == 400:
            raise AIError(502, {"ok": False, "error": "AI 服务拒绝了这次请求（参数不对）"})
        # 401 / 402（余额不足）/ 5xx：都是我们这边的问题，不让 App 误以为要升级
        raise AIError(503, {"ok": False, "error": "AI 服务暂时不可用，请稍后再试"})

    def _archive(self, payload, reply, atid, plan, conversation, status, started):
        """记一条存档。不管出什么错都不往外抛：存档坏了不能连累回复和次数。"""
        if self.archive is None:
            return
        try:
            ms = int((time.monotonic() - started) * 1000)
            self.archive.submit(ai_archive.make_record(payload, reply, atid=atid, plan=plan, conversation=conversation,
                                                       status=status, ms=ms, now=self.clock()))
        except Exception as e:
            self.log(f"存档 记录没摘成：{type(e).__name__}", flush=True)

    def _log(self, atid, status, started, usage, note=""):
        ms = int((time.monotonic() - started) * 1000)
        tokens = f" tokens {usage.get('prompt_tokens', '?')}+{usage.get('completion_tokens', '?')}" if usage else ""
        self.log(f"AI {atid[:12]} {status} {ms}ms{tokens}{' ' + note if note else ''}", flush=True)


def _upstream_error(body):
    """上游错误的简短说明（只取 error.message 前 120 字，不含请求内容）。"""
    try:
        err = json.loads(body).get("error")
        message = err.get("message") if isinstance(err, dict) else err
        return str(message)[:120]
    except Exception:
        return ""
