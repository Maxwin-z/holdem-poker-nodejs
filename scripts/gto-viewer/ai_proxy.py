"""AI 问答的代理：POST /api/ai/chat。

两条路：
- **agent 2**（带 `X-Gto-Agent: 2`，合约见 ai_agent/2/CONTRACT.md §1）：App 只发 messages；
  系统提示词、工具、模型参数都由服务端按 ai_agent/rollout.json 的变体注入（ai_agent_registry.py），
  App 带来的 system / tools / model / temperature / max_tokens / thinking 一律不认。
  按「问题」计数（X-Gto-Turn）：一个新的 turn 当天第一次调用扣一个问题（Pro 每天
  GTO_AI_PRO_DAILY_QUESTIONS 个，免费 GTO_AI_FREE_DAILY_QUESTIONS 个，默认 0 → 402），
  同一个 turn 之后的调用扣这个 turn 的调用额度（GTO_AI_TURN_CALLS，含第一次）。
- **旧路**（不带 X-Gto-Agent，过渡期，P5 删）：App 发 {messages, tools, temperature}，转发 App 的 system 和工具；
  按模型调用次数计（Pro 每天 GTO_AI_PRO_DAILY 次，免费 GTO_AI_FREE_DAILY 次）。模型参数也显式带：
  GTO_AI_MODEL、thinking disabled、GTO_AI_MAX_TOKENS。

密钥只在服务器上（billing.env 里的 GTO_AI_KEY），App 里不带。

- 谁能用：付费开着时要 X-Gto-Session；免费额度 0 = 不给用，回 402 让 App 弹付费页。
  （免费送积分 / 钻石的方案还没定，定了改这个数或换成积分扣减。）
- 上游出错的那次退回（agent 2：退回这次调用；是这个 turn 的第一次就连问题一起退）。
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

import ai_agent_registry
import ai_archive
from ai_agent_registry import AgentUnavailable, Registry, UnknownAgent, locale_or_default, with_locale

DEEPSEEK = "https://api.deepseek.com/chat/completions"
ROLES = {"system", "user", "assistant", "tool"}
MAX_BODY = 256 * 1024          # 一段会话的上下文，正常几 KB 到几十 KB
MAX_MESSAGES = 80
MAX_TOOLS = 6
MAX_CONTENT = 16_000           # 单条消息的字数
MAX_REASONING = 64_000         # assistant 的 reasoning_content（思考模式的推理原文，App 原样回传）
DAY = 86400
UUID_RE = ai_archive.UUID_RE


def utc_day(now):
    return time.strftime("%Y-%m-%d", time.gmtime(now))


class AIError(Exception):
    def __init__(self, status, body):
        super().__init__(body.get("error"))
        self.status, self.body = status, body


def _bad(message):
    return AIError(400, {"ok": False, "error": message})


def validate(req, agent=False):
    """App 发来的报文 → 要转给上游的报文（只含 messages；旧路再加 tools / temperature）。

    模型名、max_tokens、thinking 由服务器定，App 传了也不认。agent=True（带 X-Gto-Agent）时
    App 的 system 消息、tools、temperature 也直接丢掉，不检查。"""
    messages = req.get("messages")
    if not isinstance(messages, list) or not 1 <= len(messages) <= MAX_MESSAGES:
        raise _bad(f"messages 要是 1～{MAX_MESSAGES} 条的数组")
    out_messages = []
    for m in messages:
        if not isinstance(m, dict) or m.get("role") not in ROLES:
            raise _bad("每条消息要有 role（system / user / assistant / tool）")
        content = m.get("content")
        if content is not None and (not isinstance(content, str) or len(content) > MAX_CONTENT):
            raise _bad(f"content 要是不超过 {MAX_CONTENT} 字的字符串")
        calls = m.get("tool_calls")
        if calls is not None and (not isinstance(calls, list) or len(calls) > 8):
            raise _bad("tool_calls 不对")
        if agent and m["role"] == "system":
            continue
        kept = {k: m[k] for k in ("role", "content", "tool_calls", "tool_call_id", "name") if k in m}
        # reasoning_content：只认 assistant 的字符串（空串也原样带上）；别的角色带了、或是 null，悄悄丢掉 ——
        # App 原样重发历史，这里回 400 会让这段会话以后每次都失败
        reasoning = m.get("reasoning_content")
        if m["role"] == "assistant" and reasoning is not None:
            if not isinstance(reasoning, str) or len(reasoning) > MAX_REASONING:
                raise _bad(f"reasoning_content 要是不超过 {MAX_REASONING} 字的字符串")
            kept["reasoning_content"] = reasoning
        out_messages.append(kept)
    if not out_messages:
        raise _bad("除了 system 至少要有一条消息")
    out = {"messages": out_messages}
    if agent:
        return out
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
    """AI 的用量：和免费额度同一个 usage.sqlite。

    - ai_usage：旧路，每个账号每天调了几次模型。
    - ai_turn_usage：agent 2，每个账号每天每个问题（X-Gto-Turn）调了几次。当天的行数 = 用掉的问题数。
    两张表都只留昨天和今天的行。"""

    def __init__(self, path):
        self.path = str(path)
        self.lock = threading.Lock()
        db = self._db()
        try:
            with db:
                db.execute("CREATE TABLE IF NOT EXISTS ai_usage ("
                           " atid TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL,"
                           " PRIMARY KEY (atid, day)) WITHOUT ROWID")
                db.execute("CREATE TABLE IF NOT EXISTS ai_turn_usage ("
                           " atid TEXT NOT NULL, day TEXT NOT NULL, turn TEXT NOT NULL, calls INTEGER NOT NULL,"
                           " PRIMARY KEY (atid, day, turn)) WITHOUT ROWID")
        finally:
            db.close()

    def take_turn(self, atid, turn, questions, turn_calls, now):
        """agent 2 记一次调用。返回 (结果, 今天还剩几个问题, 是不是这个问题的第一次调用)。

        结果：ok / daily（今天的问题用完了）/ turn（这个问题的调用次数用完了）。
        同一个 turn 当天已经见过就不再看每日问题数（不然第 40 个问题的第二次调用会被拦）。"""
        day = utc_day(now)
        with self.lock:
            db = self._db()
            try:
                with db:
                    used = db.execute("SELECT COUNT(*) FROM ai_turn_usage WHERE atid = ? AND day = ?",
                                      (atid, day)).fetchone()[0]
                    row = db.execute("SELECT calls FROM ai_turn_usage WHERE atid = ? AND day = ? AND turn = ?",
                                     (atid, day, turn)).fetchone()
                    if row is not None:
                        left = max(0, questions - used)
                        if row[0] >= turn_calls:
                            return "turn", left, False
                        db.execute("UPDATE ai_turn_usage SET calls = calls + 1 WHERE atid = ? AND day = ? AND turn = ?",
                                   (atid, day, turn))
                        return "ok", left, False
                    if used >= questions:
                        return "daily", 0, False
                    if turn_calls < 1:
                        return "turn", max(0, questions - used), False
                    db.execute("INSERT INTO ai_turn_usage (atid, day, turn, calls) VALUES (?, ?, ?, 1)",
                               (atid, day, turn))
                    db.execute("DELETE FROM ai_turn_usage WHERE day < ?", (utc_day(now - DAY),))
                    return "ok", questions - used - 1, True
            finally:
                db.close()

    def give_back_turn(self, atid, turn, now):
        """退回一次调用。退到 0 次就删掉这一行 —— 这个问题也退回了（只有第一次调用失败才会退到 0）。"""
        day = utc_day(now)
        with self.lock:
            db = self._db()
            try:
                with db:
                    db.execute("UPDATE ai_turn_usage SET calls = calls - 1 WHERE atid = ? AND day = ? AND turn = ?",
                               (atid, day, turn))
                    db.execute("DELETE FROM ai_turn_usage WHERE atid = ? AND day = ? AND turn = ? AND calls <= 0",
                               (atid, day, turn))
            finally:
                db.close()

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
    def __init__(self, key, usage, endpoint=DEEPSEEK, model="deepseek-flash", max_tokens=2000,
                 pro_daily=300, free_daily=0, timeout=60, clock=time.time, send=post_json, log=print,
                 archive=None, registry=None, pro_daily_questions=40, free_daily_questions=0, turn_calls=6):
        if not key:
            raise ValueError("GTO_AI_KEY 是空的")
        self.key, self.usage = key, usage
        # 旧路（不带 X-Gto-Agent）的模型参数和按调用计的次数
        self.endpoint, self.model, self.max_tokens = endpoint, model, int(max_tokens)
        self.pro_daily, self.free_daily = int(pro_daily), int(free_daily)
        # agent 2：提示词注册表（ai_agent_registry.Registry；None = 只有旧路）和按问题计的次数
        self.registry = registry
        self.pro_daily_questions, self.free_daily_questions = int(pro_daily_questions), int(free_daily_questions)
        self.turn_calls = int(turn_calls)
        self.timeout, self.clock, self.send, self.log = timeout, clock, send, log
        # ai_archive.Archive（有 submit(record)）；None = 不存档
        self.archive = archive

    @classmethod
    def from_env(cls, usage_db, env, log=print):
        """没设 GTO_AI_KEY 返回 None：/api/ai/chat 回 404，App 显示「AI 服务还没开」。"""
        key = env.get("GTO_AI_KEY", "").strip()
        if not key:
            return None
        return cls(key, AIUsage(usage_db),
                   endpoint=env.get("GTO_AI_ENDPOINT", DEEPSEEK),
                   model=env.get("GTO_AI_MODEL", "deepseek-flash"),
                   max_tokens=int(env.get("GTO_AI_MAX_TOKENS", "2000")),
                   pro_daily=int(env.get("GTO_AI_PRO_DAILY", "300")),
                   free_daily=int(env.get("GTO_AI_FREE_DAILY", "0")),
                   timeout=float(env.get("GTO_AI_TIMEOUT", "60")),
                   registry=Registry.from_env(env, log=log),
                   pro_daily_questions=int(env.get("GTO_AI_PRO_DAILY_QUESTIONS", "40")),
                   free_daily_questions=int(env.get("GTO_AI_FREE_DAILY_QUESTIONS", "0")),
                   turn_calls=int(env.get("GTO_AI_TURN_CALLS", "6")),
                   log=log)

    def limit_for(self, plan):
        return self.pro_daily if plan == "pro" else self.free_daily

    def questions_for(self, plan):
        return self.pro_daily_questions if plan == "pro" else self.free_daily_questions

    def variant(self, agent, atid, variant=None):
        """agent 版本 → 变体。不认识的版本抛 AIError 400 unknown_agent；配置一份都没读到抛 503。"""
        if self.registry is None:
            raise AIError(400, {"ok": False, "code": "unknown_agent", "error": f"不认识的 X-Gto-Agent：{agent}"})
        try:
            return self.registry.pick(agent, atid, variant)
        except UnknownAgent:
            raise AIError(400, {"ok": False, "code": "unknown_agent",
                                "error": f"不认识的 X-Gto-Agent：{str(agent)[:16]}"}) from None
        except AgentUnavailable:
            raise AIError(503, {"ok": False, "code": "agent_unavailable",
                                "error": "AI 教练的配置坏了，请稍后再试"}) from None

    def agent_info(self, agent, atid, variant=None):
        """GET /api/ai/agent/<n>（CONTRACT §1.5）。system 不带 locale 那行。"""
        try:
            v = self.variant(agent, atid, variant)
        except ai_agent_registry.UnknownVariant:
            raise AIError(400, {"ok": False, "code": "unknown_variant",
                                "error": f"agent {agent} 没有变体 {str(variant)[:64]}"}) from None
        return {"ok": True, "agent": v.agent, "variant": v.name, "prompt_sha256": v.prompt_sha256,
                "system": v.system, "tools": v.tools, "params": v.public_params()}

    def chat(self, req, atid, plan, conversation=None, agent=None, locale=None, turn=None):
        """一次模型调用。返回 (响应体 bytes, 额外响应头)；拦下或上游出错抛 AIError。

        atid / plan：付费关着（本机开发）时是 ("local", "pro")；豁免账号是 ("exempt:<用户>", "pro")。
        conversation：App 带的会话 ID（X-Gto-Conversation），只给存档用。
        agent / locale / turn：X-Gto-Agent / X-Gto-Locale / X-Gto-Turn 的原值；agent 空 = 旧路。
        """
        agent = agent.strip() if isinstance(agent, str) else ""
        if agent:
            return self._chat_agent(req, atid, plan, conversation, agent, locale, turn)
        return self._chat_legacy(req, atid, plan, conversation)

    def _chat_legacy(self, req, atid, plan, conversation):
        payload = validate(req)
        payload.update(model=self.model, thinking={"type": "disabled"}, max_tokens=self.max_tokens, stream=False)
        limit = self.limit_for(plan)
        now = self.clock()
        allowed, left = self.usage.take(atid, limit, now)
        if not allowed:
            if plan != "pro":
                # reason 用 App 认识的 upgrade（PaywallReason）；积分方案定了以后换成专门的 reason
                raise AIError(402, {"ok": False, "code": "pro_required", "reason": "upgrade",
                                    "error": "AI 问答是 Pro 功能" if limit == 0 else f"今天的 {limit} 次免费 AI 问答用完了"})
            raise AIError(429, {"ok": False, "error": f"今天的 AI 问答次数到上限了（{limit} 次），明天再来"})
        meta = {"atid": atid, "plan": plan, "conversation": conversation}
        return self._forward(payload, meta, lambda: self.usage.give_back(atid, now), left)

    def _chat_agent(self, req, atid, plan, conversation, agent, locale, turn):
        # 先把所有 400 / 503 判完再扣次数
        variant = self.variant(agent, atid)
        turn = turn.strip().lower() if isinstance(turn, str) else ""
        if not UUID_RE.match(turn):
            raise AIError(400, {"ok": False, "code": "turn_required", "error": "要带 X-Gto-Turn（这个问题的 UUID）"})
        locale = locale_or_default(locale)
        payload = validate(req, agent=True)
        payload["messages"].insert(0, {"role": "system", "content": with_locale(variant.system, locale)})
        payload["tools"] = variant.tools
        payload.update(variant.upstream_params())
        payload["stream"] = False

        questions = self.questions_for(plan)
        now = self.clock()
        result, left, _first = self.usage.take_turn(atid, turn, questions, self.turn_calls, now)
        if result == "daily":
            if plan != "pro":
                raise AIError(402, {"ok": False, "code": "pro_required", "reason": "upgrade",
                                    "error": "AI 问答是 Pro 功能" if questions == 0
                                    else f"今天的 {questions} 个免费 AI 问题用完了"})
            raise AIError(429, {"ok": False, "code": "daily_questions",
                                "error": f"今天的 {questions} 个 AI 问题用完了，明天再来"})
        if result == "turn":
            raise AIError(429, {"ok": False, "code": "turn_call_limit",
                                "error": "这个问题来回太多次了，换个问法重新问吧"})
        meta = {"atid": atid, "plan": plan, "conversation": conversation, "agent": agent, "variant": variant.name,
                "locale": locale, "turn": turn, "system": variant.system}
        return self._forward(payload, meta, lambda: self.usage.give_back_turn(atid, turn, now), left)

    def _forward(self, payload, meta, refund, left):
        """转给上游。出错的三条路（连不上、200 但内容不对、非 200）都走 refund() 退回。"""
        atid = meta["atid"]
        tag = f"a{meta['agent']}/{meta['variant']}" if meta.get("agent") else ""
        started = time.monotonic()
        try:
            status, body = self.send(self.endpoint, payload, {"Authorization": f"Bearer {self.key}"}, self.timeout)
        except OSError as e:
            refund()
            self._log(atid, "net", started, None, type(e).__name__, tag)
            self._archive(payload, None, meta, "net", started)
            raise AIError(504, {"ok": False, "error": "AI 服务没响应，请稍后再试"})

        if status == 200:
            try:
                parsed = json.loads(body)
                usage = parsed.get("usage") or {}
                if not parsed.get("choices"):
                    raise ValueError("没有 choices")
            except Exception:
                refund()
                self._log(atid, 200, started, None, "bad-json", tag)
                self._archive(payload, None, meta, "bad-json", started)
                raise AIError(502, {"ok": False, "error": "AI 服务回的内容不对，请稍后再试"})
            self._log(atid, 200, started, usage, "", tag)
            self._archive(payload, parsed, meta, 200, started)
            return body, [("X-Gto-AI-Left", str(left))]

        refund()
        self._log(atid, status, started, None, _upstream_error(body), tag)
        self._archive(payload, None, meta, status, started)
        if status == 429:
            raise AIError(429, {"ok": False, "error": "AI 服务繁忙，请稍后再试"})
        if status == 400:
            raise AIError(502, {"ok": False, "error": "AI 服务拒绝了这次请求（参数不对）"})
        # 401 / 402（余额不足）/ 5xx：都是我们这边的问题，不让 App 误以为要升级
        raise AIError(503, {"ok": False, "error": "AI 服务暂时不可用，请稍后再试"})

    def feedback(self, req, atid):
        """POST /api/ai/feedback（CONTRACT §1.6）：检查后丢进存档队列，马上回。不计次数。"""
        if not isinstance(req, dict):
            raise _bad("报文要是 JSON 对象")
        conv = req.get("conversation")
        turn = req.get("turn")
        rating = req.get("rating")
        reason = req.get("reason")
        if not isinstance(conv, str) or not UUID_RE.match(conv.strip()):
            raise _bad("conversation 要是 UUID")
        if not isinstance(turn, str) or not UUID_RE.match(turn.strip()):
            raise _bad("turn 要是 UUID")
        if isinstance(rating, bool) or rating not in (-1, 0, 1) or not isinstance(rating, int):
            raise _bad("rating 要是 1、-1 或 0（0 = 撤销）")
        if reason is not None and (not isinstance(reason, str) or len(reason) > 500):
            raise _bad("reason 要是不超过 500 字的字符串")
        record = ai_archive.make_feedback(atid=atid, conversation=conv, turn=turn, rating=rating,
                                          reason=reason, now=self.clock())
        if self.archive is None:
            self.log(f"AI 反馈 {str(atid)[:12]} 存档关着，丢掉", flush=True)
        else:
            try:
                self.archive.submit(record)
            except Exception as e:
                self.log(f"AI 反馈 没交给存档：{type(e).__name__}", flush=True)
        return {"ok": True}

    def _archive(self, payload, reply, meta, status, started):
        """记一条存档。不管出什么错都不往外抛：存档坏了不能连累回复和次数。"""
        if self.archive is None:
            return
        try:
            ms = int((time.monotonic() - started) * 1000)
            self.archive.submit(ai_archive.make_record(payload, reply, status=status, ms=ms, now=self.clock(), **meta))
        except Exception as e:
            self.log(f"存档 记录没摘成：{type(e).__name__}", flush=True)

    def _log(self, atid, status, started, usage, note="", tag=""):
        ms = int((time.monotonic() - started) * 1000)
        tokens = ""
        if usage:
            tokens = f" tokens {usage.get('prompt_tokens', '?')}+{usage.get('completion_tokens', '?')}"
            if isinstance(usage.get("prompt_cache_hit_tokens"), int):
                tokens += f" cache {usage['prompt_cache_hit_tokens']}"
        self.log(f"AI {atid[:12]}{' ' + tag if tag else ''} {status} {ms}ms{tokens}{' ' + note if note else ''}",
                 flush=True)


def _upstream_error(body):
    """上游错误的简短说明（只取 error.message 前 120 字，不含请求内容）。"""
    try:
        err = json.loads(body).get("error")
        message = err.get("message") if isinstance(err, dict) else err
        return str(message)[:120]
    except Exception:
        return ""
