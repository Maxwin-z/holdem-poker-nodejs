"""AI 会话存档：每次模型调用记一行到 MySQL，给我们自己看（不是给用户同步用的）。

记什么：
- 这次请求里「最后一条 assistant 之后」的消息 —— 也就是这一轮新增的：用户打的字、点选补充、工具结果。
  App 每次都重发最近一段历史（最多 40 条），只记新增的就不会一段会话存几十遍重复的。
- 模型这次的回复（正文 + 要调的工具）、状态（200 / 上游错误码 / net）、耗时、token 数。
- App 带的会话 ID（X-Gto-Conversation，UUID；不对就记 NULL）。同一段会话按 (atid, conversation, id)
  排下来就能接成完整的来回；出错后重试会让同一句用户的话出现两次，看 status 区分。
- 系统提示词 + 工具清单按 sha256 去重，单独放 ai_prompts 表；ai_turns 只记 hash。
  agent 2 的系统提示词记变体原文（不带 `App UI locale` 那行，locale 单独一列），hash 和
  GET /api/ai/agent/<n> 的 prompt_sha256 是同一个值（ai_agent_registry.prompt_hash）。
- agent 2 另记 agent / variant / locale / turn；缓存命中和未命中的输入 token、推理 token。
- 数字核对（ai_numcheck.py，CONTRACT §5）：回复正文里的数在不在这次请求的系统提示词、用户的话、工具结果里，
  找不到的记进 ungrounded_numbers（JSON 数组；没核对 = NULL）。**在后台线程里算**，不占请求线程。
- 👍/👎（ai_feedback 表，POST /api/ai/feedback）也走同一个后台队列：(atid, conversation, turn) 一行，
  最后一次点的算数，rating 0 = 删掉。
不记 IP、User-Agent。

老库升级：连上时查 information_schema.COLUMNS，ai_turns 缺哪几列就 ALTER TABLE … ADD COLUMN 补上
（MySQL 8.0 没有 ADD COLUMN IF NOT EXISTS）。账号要有 ALTER 权限，没有的话打一行「存档 加列失败」，
之后连不上（每 30 秒重试一次），存档全丢 —— 不影响回复。

怎么写：请求线程只摘一条小记录丢进有界队列，后台线程写库。库连不上、队列满了就丢这一条，
**绝不影响 AI 回复和次数**。连不上之后 30 秒内的记录直接丢，免得每条都卡 5 秒连接超时。

开关：GTO_MYSQL_HOST / USER / PASSWORD / DATABASE 有一个空 = 关；端口不对 = 关；导入不了 pymysql = 关。
开的时候后台线程先连一次、建表，打一行「连上了 / 连不上」—— 白名单、账号密码对不对看这一行。

TLS：pymysql 默认是 PREFERRED（服务器支持就加密、不验证书，不支持就明文），连上那行会写是哪种。
"""

import json
import queue
import re
import threading
import time
from datetime import datetime, timezone

import ai_numcheck
from ai_agent_registry import prompt_hash, tools_json

QUEUE_MAX = 200                # 一条记录一般几 KB，最大不超过请求体上限 256 KB
RETRY_AFTER = 30               # 连不上之后多少秒内不再试
LOG_EVERY = 60                 # 同一类错误多少秒打一次
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS ai_turns (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  created_at DATETIME(3) NOT NULL COMMENT 'UTC',
  atid VARCHAR(80) NOT NULL COMMENT 'appTransactionId；本机 local，豁免账号 exempt:<用户>',
  plan VARCHAR(16) NOT NULL,
  conversation CHAR(36) NULL COMMENT 'App 的会话 ID',
  status VARCHAR(8) NOT NULL COMMENT '200 / 上游状态码 / net / bad-json',
  ms INT NOT NULL,
  model VARCHAR(64) NULL COMMENT '上游回的模型名',
  prompt_tokens INT NULL,
  completion_tokens INT NULL,
  prompt_hash CHAR(64) NOT NULL COMMENT 'ai_prompts.hash',
  n_messages SMALLINT NOT NULL COMMENT '这次请求一共几条消息（含系统提示词）',
  user_text MEDIUMTEXT NULL COMMENT '新增消息里用户的话，多条用空行隔开',
  reply_text MEDIUMTEXT NULL COMMENT '模型回复的正文',
  tool_calls MEDIUMTEXT NULL COMMENT '模型要调的工具（JSON）',
  new_messages MEDIUMTEXT NOT NULL COMMENT '这一轮新增的消息原文（JSON 数组）',
  agent VARCHAR(8) NULL COMMENT 'X-Gto-Agent；旧路 NULL',
  variant VARCHAR(64) NULL COMMENT 'rollout.json 的变体（提示词名）',
  locale VARCHAR(35) NULL COMMENT 'X-Gto-Locale（校验后）',
  turn CHAR(36) NULL COMMENT 'X-Gto-Turn：问题 ID',
  cache_hit_tokens INT NULL COMMENT 'usage.prompt_cache_hit_tokens',
  cache_miss_tokens INT NULL COMMENT 'usage.prompt_cache_miss_tokens',
  reasoning_tokens INT NULL COMMENT 'usage.completion_tokens_details.reasoning_tokens',
  ungrounded_numbers TEXT NULL COMMENT '数字核对没找到出处的数（JSON 数组）；NULL = 没核对',
  KEY by_conversation (atid, conversation, id),
  KEY by_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS ai_prompts (
  hash CHAR(64) NOT NULL PRIMARY KEY,
  first_seen DATETIME(3) NOT NULL COMMENT 'UTC',
  system_prompt MEDIUMTEXT NOT NULL,
  tools MEDIUMTEXT NOT NULL COMMENT 'JSON'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS ai_feedback (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  created_at DATETIME(3) NOT NULL COMMENT 'UTC；最后一次点的时间',
  atid VARCHAR(80) NOT NULL,
  conversation CHAR(36) NOT NULL,
  turn CHAR(36) NOT NULL COMMENT '和 ai_turns.turn 对得上',
  rating TINYINT NOT NULL COMMENT '1 = 👍，-1 = 👎',
  reason TEXT NULL,
  UNIQUE KEY one_per_turn (atid, conversation, turn)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
]

# 老库（808f19b 建的 ai_turns）要补的列：(列名, 定义)。和上面 CREATE TABLE 里的写法一致
NEW_TURN_COLUMNS = [
    ("agent", "VARCHAR(8) NULL COMMENT 'X-Gto-Agent；旧路 NULL'"),
    ("variant", "VARCHAR(64) NULL COMMENT 'rollout.json 的变体（提示词名）'"),
    ("locale", "VARCHAR(35) NULL COMMENT 'X-Gto-Locale（校验后）'"),
    ("turn", "CHAR(36) NULL COMMENT 'X-Gto-Turn：问题 ID'"),
    ("cache_hit_tokens", "INT NULL COMMENT 'usage.prompt_cache_hit_tokens'"),
    ("cache_miss_tokens", "INT NULL COMMENT 'usage.prompt_cache_miss_tokens'"),
    ("reasoning_tokens", "INT NULL COMMENT 'usage.completion_tokens_details.reasoning_tokens'"),
    ("ungrounded_numbers", "TEXT NULL COMMENT '数字核对没找到出处的数（JSON 数组）；NULL = 没核对'"),
]
TURN_COLUMNS_SQL = ("SELECT COLUMN_NAME FROM information_schema.COLUMNS"
                    " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ai_turns'")

INSERT_TURN = ("INSERT INTO ai_turns (created_at, atid, plan, conversation, status, ms, model, prompt_tokens,"
               " completion_tokens, prompt_hash, n_messages, user_text, reply_text, tool_calls, new_messages,"
               " agent, variant, locale, turn, cache_hit_tokens, cache_miss_tokens, reasoning_tokens,"
               " ungrounded_numbers)"
               " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,"
               " %s, %s, %s, %s, %s, %s, %s, %s)")
INSERT_PROMPT = "INSERT IGNORE INTO ai_prompts (hash, first_seen, system_prompt, tools) VALUES (%s, %s, %s, %s)"
# 同一个 (atid, conversation, turn) 再点一次：覆盖评分、理由和时间
UPSERT_FEEDBACK = ("INSERT INTO ai_feedback (created_at, atid, conversation, turn, rating, reason)"
                   " VALUES (%s, %s, %s, %s, %s, %s)"
                   " ON DUPLICATE KEY UPDATE created_at = VALUES(created_at), rating = VALUES(rating),"
                   " reason = VALUES(reason)")
DELETE_FEEDBACK = "DELETE FROM ai_feedback WHERE atid = %s AND conversation = %s AND turn = %s"


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _int(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _uuid(value):
    v = value.strip().lower() if isinstance(value, str) else ""
    return v if UUID_RE.match(v) else None


def make_record(payload, reply, *, atid, plan, conversation, status, ms, now,
                agent=None, variant=None, locale=None, turn=None, system=None):
    """一次模型调用 → 一条存档记录（普通 dict，丢进队列用）。

    payload：validate() 之后、转给上游的报文（agent 2 已经注入了系统提示词和工具）；
    reply：上游 200 时解析好的响应，否则 None。
    system：agent 2 传变体原文（不带 locale 那行），存进 ai_prompts、算 hash；None = 用报文里的 system 消息。
    数字核对不在这里算（请求线程）：记下回复正文和来源，后台线程写库前再算。"""
    messages = payload["messages"]
    last = max((i for i, m in enumerate(messages) if m.get("role") == "assistant"), default=-1)
    new = [m for m in messages[last + 1:] if m.get("role") != "system"]
    sent_system = "\n\n".join(m["content"] for m in messages
                               if m.get("role") == "system" and isinstance(m.get("content"), str))
    if system is None:
        system = sent_system
    tools = tools_json(payload.get("tools") or [])
    users = [m["content"] for m in new if m.get("role") == "user" and isinstance(m.get("content"), str)]

    message, usage, model = {}, {}, None
    if isinstance(reply, dict):
        choices = reply.get("choices") or []
        if choices and isinstance(choices[0], dict):
            message = choices[0].get("message") or {}
        usage = reply.get("usage") or {}
        model = reply.get("model") if isinstance(reply.get("model"), str) else None
    if not isinstance(usage, dict):
        usage = {}
    details = usage.get("completion_tokens_details")
    content = message.get("content") if isinstance(message.get("content"), str) else None
    calls = message.get("tool_calls") or None
    # 数字核对的来源（CONTRACT §5）：发出去的系统提示词 + 这次请求里所有 user / tool 消息
    sources = None
    if content:
        sources = [sent_system] + [m["content"] for m in messages
                                   if m.get("role") in ("user", "tool") and isinstance(m.get("content"), str)]

    return {
        "kind": "turn",
        "created_at": datetime.fromtimestamp(now, timezone.utc).replace(tzinfo=None),
        "atid": str(atid)[:80],
        "plan": str(plan)[:16],
        "conversation": _uuid(conversation),
        "status": str(status)[:8],
        "ms": int(ms),
        "model": model[:64] if model else None,
        "prompt_tokens": _int(usage.get("prompt_tokens")),
        "completion_tokens": _int(usage.get("completion_tokens")),
        "prompt_hash": prompt_hash(system, tools),
        "system_prompt": system,
        "tools": tools,
        "n_messages": len(messages),
        "user_text": "\n\n".join(users) or None,
        "reply_text": content,
        "tool_calls": _json(calls) if calls else None,
        "new_messages": _json(new),
        "agent": str(agent)[:8] if agent else None,
        "variant": str(variant)[:64] if variant else None,
        "locale": str(locale)[:35] if locale else None,
        "turn": _uuid(turn),
        "cache_hit_tokens": _int(usage.get("prompt_cache_hit_tokens")),
        "cache_miss_tokens": _int(usage.get("prompt_cache_miss_tokens")),
        "reasoning_tokens": _int(details.get("reasoning_tokens")) if isinstance(details, dict) else None,
        "check_sources": sources,
    }


def make_feedback(*, atid, conversation, turn, rating, reason, now):
    """👍/👎 → 一条存档记录。conversation / turn 调用方已经查过是 UUID。"""
    reason = reason.strip() if isinstance(reason, str) else ""
    return {
        "kind": "feedback",
        "created_at": datetime.fromtimestamp(now, timezone.utc).replace(tzinfo=None),
        "atid": str(atid)[:80],
        "conversation": _uuid(conversation),
        "turn": _uuid(turn),
        "rating": int(rating),
        "reason": reason[:500] or None,
    }


def numcheck(record):
    """后台线程里算数字核对。返回 JSON 数组文本；没核对或算出错 → None。"""
    sources = record.get("check_sources")
    if sources is None or not record.get("reply_text"):
        return None
    try:
        return _json(ai_numcheck.ungrounded(record["reply_text"], sources))
    except Exception:
        return None


def _connect_pymysql(cfg):
    import pymysql
    return pymysql.connect(host=cfg["host"], port=cfg["port"], user=cfg["user"], password=cfg["password"],
                           database=cfg["database"], charset="utf8mb4", autocommit=True,
                           connect_timeout=5, read_timeout=10, write_timeout=10)


class Archive:
    """后台写库。submit() 不阻塞、不抛异常。"""

    def __init__(self, cfg, connect=_connect_pymysql, log=print, clock=time.time, start=True):
        self.cfg, self.connect, self.log, self.clock = cfg, connect, log, clock
        self.q = queue.Queue(maxsize=QUEUE_MAX)
        self.conn = None
        self.prompts = set()          # 已经写过的 prompt_hash
        self.down_until = 0.0
        self.dropped = 0
        self.written = 0
        self._last_log = {}
        if start:
            self.start()

    def start(self):
        threading.Thread(target=self._run, name="ai-archive", daemon=True).start()

    @property
    def where(self):
        c = self.cfg
        return f"{c['user']}@{c['host']}:{c['port']}/{c['database']}"

    @classmethod
    def from_env(cls, env, log=print, **kw):
        """返回 (Archive 或 None, 启动时打的一行说明)。"""
        keys = ("GTO_MYSQL_HOST", "GTO_MYSQL_USER", "GTO_MYSQL_PASSWORD", "GTO_MYSQL_DATABASE")
        values = {k: env.get(k, "").strip() for k in keys}
        if not all(values.values()):
            missing = "、".join(k.removeprefix("GTO_MYSQL_") for k, v in values.items() if not v)
            return None, f"关（GTO_MYSQL_ 没填全：缺 {missing}）"
        try:
            port = int(env.get("GTO_MYSQL_PORT", "").strip() or "3306")
            if not 0 < port < 65536:
                raise ValueError
        except ValueError:
            return None, "关（GTO_MYSQL_PORT 不是端口号）"
        if "connect" not in kw:
            try:
                import pymysql  # noqa: F401
            except ImportError:
                return None, "关（没装 pymysql：deploy.sh 按 requirements.txt 装）"
        cfg = {"host": values["GTO_MYSQL_HOST"], "port": port, "user": values["GTO_MYSQL_USER"],
               "password": env.get("GTO_MYSQL_PASSWORD", ""), "database": values["GTO_MYSQL_DATABASE"]}
        archive = cls(cfg, log=log, **kw)
        return archive, f"开：{archive.where}（连没连上看下一行「存档 连上了 / 连不上」）"

    # —— 请求线程 ——

    def submit(self, record):
        try:
            self.q.put_nowait(record)
        except queue.Full:
            self.dropped += 1
            self._say("full", f"存档 队列满了，丢掉一条（累计丢 {self.dropped}）")

    # —— 后台线程 ——

    def _run(self):
        self._ensure()                # 启动时先连一次，打一行结果
        while True:
            record = self.q.get()
            try:
                if record is None:
                    return
                self._write(record)
            finally:
                self.q.task_done()

    def drain(self):
        """测试用：等队列里的都处理完。"""
        self.q.join()

    def stop(self):
        self.q.put(None)

    def _ensure(self):
        """有可用连接返回 True。连不上记下 down_until，30 秒内不再试。"""
        if self.conn is not None:
            return True
        if self.clock() < self.down_until:
            return False
        conn, step = None, "connect"
        try:
            conn = self.connect(self.cfg)
            with conn.cursor() as cur:
                for ddl in SCHEMA:
                    cur.execute(ddl)
                step = "migrate"
                added = self._migrate(cur)
                step = "connect"
                cur.execute("SELECT VERSION()")
                version = cur.fetchone()[0]
        except Exception as e:
            self.conn = conn          # 连上了但建表 / 加列失败（没权限）：也要关掉
            self._close()
            self.down_until = self.clock() + RETRY_AFTER
            if step == "migrate":
                self._say("migrate", f"存档 ai_turns 加列失败（账号要有 ALTER 权限），先不写：{_brief(e)}")
            else:
                self._say("connect", f"存档 连不上 {self.where}：{_brief(e)}")
            return False
        self.conn = conn
        tls = "TLS 加密" if getattr(conn, "_secure", False) else "明文（服务器没开 SSL）"
        extra = f"；ai_turns 补了 {len(added)} 列（{'、'.join(added)}）" if added else ""
        self._say("ok", f"存档 连上了：MySQL {version}，{tls}{extra}", force=True)
        return True

    @staticmethod
    def _migrate(cur):
        """老的 ai_turns 缺哪几列补哪几列（一条 ALTER）。返回补上的列名。"""
        cur.execute(TURN_COLUMNS_SQL)
        have = {str(row[0]).lower() for row in cur.fetchall()}
        missing = [(name, ddl) for name, ddl in NEW_TURN_COLUMNS if name not in have]
        if missing:
            cur.execute("ALTER TABLE ai_turns " + ", ".join(f"ADD COLUMN {name} {ddl}" for name, ddl in missing))
        return [name for name, _ in missing]

    def _write(self, r):
        if r.get("kind") == "feedback":
            return self._write_with_retry(lambda cur: self._exec_feedback(cur, r), after=None)
        # 数字核对只算一次（不放进重试里），算出错就记 NULL
        ungrounded = numcheck(r)
        return self._write_with_retry(lambda cur: self._exec_turn(cur, r, ungrounded),
                                      after=lambda: self.prompts.add(r["prompt_hash"]))

    def _exec_turn(self, cur, r, ungrounded):
        if r["prompt_hash"] not in self.prompts:
            cur.execute(INSERT_PROMPT, (r["prompt_hash"], r["created_at"], r["system_prompt"], r["tools"]))
        cur.execute(INSERT_TURN, (r["created_at"], r["atid"], r["plan"], r["conversation"], r["status"],
                                  r["ms"], r["model"], r["prompt_tokens"], r["completion_tokens"],
                                  r["prompt_hash"], r["n_messages"], r["user_text"], r["reply_text"],
                                  r["tool_calls"], r["new_messages"],
                                  r.get("agent"), r.get("variant"), r.get("locale"), r.get("turn"),
                                  r.get("cache_hit_tokens"), r.get("cache_miss_tokens"), r.get("reasoning_tokens"),
                                  ungrounded))

    @staticmethod
    def _exec_feedback(cur, r):
        key = (r["atid"], r["conversation"], r["turn"])
        if r["rating"] == 0:
            cur.execute(DELETE_FEEDBACK, key)
        else:
            cur.execute(UPSERT_FEEDBACK, (r["created_at"], *key, r["rating"], r["reason"]))

    def _write_with_retry(self, execute, after):
        for attempt in (1, 2):        # 闲置太久被服务器断开：重连再试一次
            if not self._ensure():
                self.dropped += 1
                return
            try:
                with self.conn.cursor() as cur:
                    execute(cur)
                if after is not None:
                    after()
                self.written += 1
                return
            except Exception as e:
                self._close()
                if attempt == 2:
                    self.dropped += 1
                    self._say("write", f"存档 写不进去，丢掉一条（累计丢 {self.dropped}）：{_brief(e)}")

    def _close(self):
        conn, self.conn = self.conn, None
        try:
            if conn is not None:
                conn.close()
        except Exception:
            pass

    def _say(self, kind, text, force=False):
        now = self.clock()
        if force or now - self._last_log.get(kind, -LOG_EVERY) >= LOG_EVERY:
            self._last_log[kind] = now
            self.log(text, flush=True)


def _brief(e):
    """错误类名 + 前 160 字。MySQL 的报错不带我们写进去的内容。"""
    return f"{type(e).__name__} {str(e)[:160]}".strip()
