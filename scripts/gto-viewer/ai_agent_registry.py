"""AI 教练的提示词注册表：读 ai_agent/（合约见 ai_agent/2/CONTRACT.md §1）。

    ai_agent/rollout.json            每个合约版本的变体、流量比例、模型参数
    ai_agent/<n>/tools.json          合约 n 的工具 schema
    ai_agent/<n>/prompts/<变体>.md    系统提示词

- 目录：环境变量 GTO_AI_AGENT_DIR，默认和本文件同目录的 ai_agent/。
- 分桶：int(sha256(f"{atid}:{agent}").hexdigest(), 16) % 100，按 rollout.json 里的顺序累加 pct 落桶。
  同一个账号固定落在同一个变体，提示词前缀稳定，上游缓存也稳定。
- 热加载：每次取配置时看一眼这些文件的 mtime + 大小，变了就重读。新配置不合法 → 继续用上一份好的，
  打一行日志（同一份坏文件只打一次）；坏文件改好或缺的文件补上后自动再试。
- 启动时就不合法 → 没有可用配置，带 X-Gto-Agent 的请求回 503（不是 unknown_agent，免得 App 当成合约不对）。

系统提示词 = 文件原文（不去掉结尾换行）。发给上游时用 with_locale() 在最后补一行 `App UI locale: <x>`：
原文不以换行结尾就先补一个 \\n，再接 `App UI locale: <x>`，后面不带换行。直连模式（调试版 App、评测）照这条拼。

只用标准库。
"""

import hashlib
import json
import os
import re
import threading
from pathlib import Path

DEFAULT_DIR = Path(__file__).resolve().parent / "ai_agent"
THINKING = ("disabled", "enabled")
PROMPT_NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")     # 变体名就是文件名：不许带 / 和 ..
AGENT_NAME = re.compile(r"^[0-9]{1,4}$")
LOCALE_RE = re.compile(r"^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$")


class ConfigError(Exception):
    pass


class AgentUnavailable(Exception):
    """启动以来一份合法配置都没读到。"""


class UnknownAgent(Exception):
    pass


class UnknownVariant(Exception):
    pass


def locale_or_default(value):
    """X-Gto-Locale → 合法就原样用（去掉首尾空白），否则 en（CONTRACT §1.1）。"""
    value = (value or "").strip()
    return value if LOCALE_RE.match(value) and len(value) <= 35 else "en"


def with_locale(system, locale):
    """系统提示词最后补一行界面语言。代理、调试版直连、评测都按这一个拼法。"""
    return (system if system.endswith("\n") else system + "\n") + f"App UI locale: {locale}"


def tools_json(tools):
    """工具清单的规范 JSON（存档 ai_prompts.tools 和 prompt hash 都用它）。"""
    return json.dumps(tools, ensure_ascii=False, separators=(",", ":"))


def prompt_hash(system, tools):
    """sha256(系统提示词 + "\\n\\0\\n" + 工具清单规范 JSON)。

    就是存档 ai_turns.prompt_hash / ai_prompts.hash，也是 GET /api/ai/agent/<n> 的 prompt_sha256。
    agent 2 的 system 是变体原文（不带 locale 那行）。"""
    tools_text = tools if isinstance(tools, str) else tools_json(tools)
    return hashlib.sha256((system + "\n\0\n" + tools_text).encode()).hexdigest()


def bucket(atid, agent):
    return int(hashlib.sha256(f"{atid}:{agent}".encode()).hexdigest(), 16) % 100


class Variant:
    """一个变体：提示词 + 工具 + 上游参数。"""

    def __init__(self, agent, spec, system, tools):
        self.agent, self.name = agent, spec["prompt"]
        self.pct = spec["pct"]
        self.model, self.thinking = spec["model"], spec["thinking"]
        self.max_tokens = spec["max_tokens"]
        self.temperature = spec.get("temperature")
        self.reasoning_effort = spec.get("reasoning_effort")
        self.system, self.tools = system, tools
        self.prompt_sha256 = prompt_hash(system, tools)

    def upstream_params(self):
        """CONTRACT §1.2：每次都显式带。thinking 开着时不带 temperature（思考模式不认），有就带 reasoning_effort。"""
        out = {"model": self.model, "thinking": {"type": self.thinking}, "max_tokens": self.max_tokens}
        if self.thinking == "enabled":
            if self.reasoning_effort:
                out["reasoning_effort"] = self.reasoning_effort
        elif self.temperature is not None:
            out["temperature"] = self.temperature
        return out

    def public_params(self):
        """GET /api/ai/agent/<n> 的 params：和代理实际发的一致，thinking 写成字符串。"""
        out = {"model": self.model, "thinking": self.thinking, "max_tokens": self.max_tokens}
        if self.thinking == "enabled":
            if self.reasoning_effort:
                out["reasoning_effort"] = self.reasoning_effort
        elif self.temperature is not None:
            out["temperature"] = self.temperature
        return out


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _check_variant(agent, i, v):
    where = f"rollout.json {agent}[{i}]"
    if not isinstance(v, dict):
        raise ConfigError(f"{where} 不是对象")
    prompt = v.get("prompt")
    if not isinstance(prompt, str) or not PROMPT_NAME.match(prompt):
        raise ConfigError(f"{where}.prompt 要是小写字母 / 数字 / - _ 组成的名字")
    pct = v.get("pct")
    if not isinstance(pct, int) or isinstance(pct, bool) or not 0 <= pct <= 100:
        raise ConfigError(f"{where}.pct 要是 0～100 的整数")
    if not isinstance(v.get("model"), str) or not v["model"].strip():
        raise ConfigError(f"{where}.model 要是非空字符串")
    if v.get("thinking") not in THINKING:
        raise ConfigError(f"{where}.thinking 要是 disabled / enabled")
    mt = v.get("max_tokens")
    if not isinstance(mt, int) or isinstance(mt, bool) or not 1 <= mt <= 64000:
        raise ConfigError(f"{where}.max_tokens 要是 1～64000 的整数")
    if "temperature" in v and (not _num(v["temperature"]) or not 0 <= v["temperature"] <= 2):
        raise ConfigError(f"{where}.temperature 要是 0～2 的数")
    if "reasoning_effort" in v:
        if v["thinking"] != "enabled":
            raise ConfigError(f"{where}.reasoning_effort 只能和 thinking: enabled 一起用")
        if not isinstance(v["reasoning_effort"], str) or not v["reasoning_effort"].strip():
            raise ConfigError(f"{where}.reasoning_effort 要是非空字符串")


def _check_tools(agent, tools):
    where = f"{agent}/tools.json"
    if not isinstance(tools, list) or not tools:
        raise ConfigError(f"{where} 要是非空数组")
    names = set()
    for i, t in enumerate(tools):
        fn = t.get("function") if isinstance(t, dict) else None
        if not isinstance(t, dict) or t.get("type") != "function" or not isinstance(fn, dict):
            raise ConfigError(f"{where}[{i}] 要是 {{type: function, function: {{…}}}}")
        name = fn.get("name")
        if not isinstance(name, str) or not re.match(r"^[A-Za-z0-9_-]{1,64}$", name) or name in names:
            raise ConfigError(f"{where}[{i}].function.name 不对或重复")
        names.add(name)
        if "description" in fn and not isinstance(fn["description"], str):
            raise ConfigError(f"{where}[{i}].function.description 要是字符串")
        params = fn.get("parameters")
        if not isinstance(params, dict) or params.get("type") != "object" \
                or not isinstance(params.get("properties", {}), dict):
            raise ConfigError(f"{where}[{i}].function.parameters 要是 type: object 的 JSON Schema")


def _read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ConfigError(f"缺文件 {path.name}") from None
    except (OSError, ValueError) as e:
        raise ConfigError(f"{path.name} 读不了或不是 JSON：{type(e).__name__} {str(e)[:100]}") from None


def load(root):
    """读一遍、全量检查。返回 {agent: [Variant, …]}；不合法抛 ConfigError。"""
    root = Path(root)
    rollout = _read_json(root / "rollout.json")
    if not isinstance(rollout, dict):
        raise ConfigError("rollout.json 要是对象")
    config = {}
    for agent, variants in rollout.items():
        if agent.startswith("_"):            # _doc 之类的注释键
            continue
        if not AGENT_NAME.match(agent):
            raise ConfigError(f"rollout.json 的键 {agent!r} 不是合约版本号")
        if not isinstance(variants, list) or not variants:
            raise ConfigError(f"rollout.json {agent} 要是非空数组")
        for i, v in enumerate(variants):
            _check_variant(agent, i, v)
        if len({v["prompt"] for v in variants}) != len(variants):
            raise ConfigError(f"rollout.json {agent} 有重复的变体")
        total = sum(v["pct"] for v in variants)
        if total != 100:
            raise ConfigError(f"rollout.json {agent} 的 pct 加起来是 {total}，要是 100")
        tools = _read_json(root / agent / "tools.json")
        _check_tools(agent, tools)
        out = []
        for v in variants:
            path = root / agent / "prompts" / f"{v['prompt']}.md"
            try:
                system = path.read_text(encoding="utf-8")
            except FileNotFoundError:
                raise ConfigError(f"缺提示词 {agent}/prompts/{v['prompt']}.md") from None
            except (OSError, UnicodeDecodeError) as e:
                raise ConfigError(f"提示词 {agent}/prompts/{v['prompt']}.md 读不了：{type(e).__name__}") from None
            if not system.strip():
                raise ConfigError(f"提示词 {agent}/prompts/{v['prompt']}.md 是空的")
            out.append(Variant(agent, v, system, tools))
        config[agent] = out
    if not config:
        raise ConfigError("rollout.json 里一个合约版本都没有")
    return config


def _signature(root):
    """rollout.json + 各版本的 tools.json + prompts/*.md 的 (路径, mtime_ns, 大小)。缺的文件也算进去。"""
    root = Path(root)
    paths = [root / "rollout.json"]
    try:
        for d in sorted(root.iterdir()):
            if d.is_dir() and AGENT_NAME.match(d.name):
                paths.append(d / "tools.json")
                prompts = d / "prompts"
                if prompts.is_dir():
                    paths.extend(sorted(prompts.glob("*.md")))
    except OSError:
        pass
    sig = []
    for p in paths:
        try:
            st = os.stat(p)
            sig.append((str(p), st.st_mtime_ns, st.st_size))
        except OSError:
            sig.append((str(p), None, None))
    return tuple(sig)


class Registry:
    def __init__(self, root=DEFAULT_DIR, log=print):
        self.root, self.log = Path(root), log
        self.lock = threading.Lock()
        self.config = None           # 最后一份好的配置
        self.sig = None              # 最后一次尝试读的文件签名（不论成败）
        self.error = None            # 最后一次读失败的原因（读成功就清掉）
        self.refresh()

    @classmethod
    def from_env(cls, env, log=print):
        return cls(env.get("GTO_AI_AGENT_DIR", "").strip() or DEFAULT_DIR, log=log)

    def refresh(self):
        """文件变了就重读。返回当前可用的配置（可能是 None）。"""
        sig = _signature(self.root)
        with self.lock:
            if sig == self.sig:
                return self.config
            self.sig = sig
            try:
                config = load(self.root)
            except ConfigError as e:
                self.error = str(e)
                kept = "继续用上一份" if self.config is not None else "没有可用的配置，带 X-Gto-Agent 的请求回 503"
                self.log(f"AI 提示词 {self.root} 不合法（{e}）：{kept}", flush=True)
                return self.config
            if self.config is not None:
                self.log(f"AI 提示词 重新读了：{self.describe(config)}", flush=True)
            self.config, self.error = config, None
            return config

    def agents(self):
        config = self.refresh()
        return sorted(config) if config else []

    def pick(self, agent, atid, variant=None):
        """atid 该用哪个变体。没有可用配置 → AgentUnavailable；agent 不认识 → UnknownAgent；
        指定的 variant 没有 → UnknownVariant。"""
        config = self.refresh()
        if config is None:
            raise AgentUnavailable(self.error or "没有配置")
        variants = config.get(agent) if isinstance(agent, str) and not agent.startswith("_") else None
        if variants is None:
            raise UnknownAgent(agent)
        if variant is not None:
            for v in variants:
                if v.name == variant:
                    return v
            raise UnknownVariant(variant)
        b, acc = bucket(atid, agent), 0
        for v in variants:
            acc += v.pct
            if b < acc:
                return v
        return variants[-1]          # pct 加起来是 100，走不到这里

    @staticmethod
    def describe(config):
        return "；".join(f"agent {a}: " + "、".join(f"{v.name} {v.pct}%（{v.model}，thinking {v.thinking}）"
                                                    for v in vs) for a, vs in sorted(config.items()))


if __name__ == "__main__":
    # deploy.sh 用：严格读一遍，不合法就非零退出（别重启）
    import sys
    root = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_DIR
    try:
        print(Registry.describe(load(root)))
    except ConfigError as e:
        print(f"✗ {root}：{e}", file=sys.stderr)
        sys.exit(1)
