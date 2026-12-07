"""提示词注册表（ai_agent_registry.py）的测试。只用标准库。

    python3 -m unittest test_ai_agent_registry
"""

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ai_agent_registry as reg                     # noqa: E402
from ai_agent_registry import (AgentUnavailable, Registry, UnknownAgent, UnknownVariant,  # noqa: E402
                               bucket, locale_or_default, with_locale)

TOOLS = [{"type": "function", "function": {"name": "preflop_lookup", "description": "d",
                                           "parameters": {"type": "object", "properties": {}}}}]


def variant(prompt, pct, **kw):
    return {"prompt": prompt, "pct": pct, "model": "deepseek-flash", "thinking": "disabled",
            "max_tokens": 2000, "temperature": 0.4, **kw}


def make_dir(rollout=None, prompts=None, tools=TOOLS):
    root = Path(tempfile.mkdtemp())
    rollout = rollout if rollout is not None else {"_doc": "x", "2": [variant("coach-a", 90), variant("coach-b", 10)]}
    (root / "rollout.json").write_text(json.dumps(rollout))
    (root / "2" / "prompts").mkdir(parents=True)
    (root / "2" / "tools.json").write_text(json.dumps(tools))
    for name, text in (prompts or {"coach-a": "You are A.\n", "coach-b": "You are B."}).items():
        (root / "2" / "prompts" / f"{name}.md").write_text(text)
    return root


def touch(path, text):
    """改文件并把 mtime 往后推，免得同一纳秒内改两次测不出来。"""
    path = Path(path)
    old = path.stat().st_mtime_ns if path.exists() else 0
    path.write_text(text)
    t = max(old + 1_000_000_000, path.stat().st_mtime_ns)
    os.utime(path, ns=(t, t))


class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.logs = []

    def make(self, root):
        return Registry(root, log=lambda t, **_: self.logs.append(t))

    def test_real_contract_dir_loads(self):
        # 只查真目录读得进来、合约 2 的三个工具名在（比例、模型、变体会随灰度改，这里不钉）
        config = reg.load(reg.DEFAULT_DIR)
        self.assertEqual(sum(v.pct for v in config["2"]), 100)
        for v in config["2"]:
            self.assertEqual({t["function"]["name"] for t in v.tools}, {"preflop_lookup", "postflop_lookup", "equity"})
            self.assertEqual(v.system, (reg.DEFAULT_DIR / f"2/prompts/{v.name}.md").read_text(encoding="utf-8"))

    def test_bucket_is_deterministic_and_matches_formula(self):
        want = int(hashlib.sha256(b"atid-123:2").hexdigest(), 16) % 100
        self.assertEqual(bucket("atid-123", "2"), want)
        self.assertEqual(bucket("atid-123", "2"), bucket("atid-123", "2"))
        r = self.make(make_dir())
        picks = {a: r.pick("2", a).name for a in (f"atid-{i}" for i in range(400))}
        for a, name in picks.items():
            self.assertEqual(name, "coach-a" if bucket(a, "2") < 90 else "coach-b")
            self.assertEqual(r.pick("2", a).name, name)          # 同一个账号固定一个变体
        share_b = sum(n == "coach-b" for n in picks.values()) / len(picks)
        self.assertTrue(0.03 < share_b < 0.2, share_b)

    def test_pct_zero_variant_never_picked_but_can_be_forced(self):
        r = self.make(make_dir({"2": [variant("coach-a", 100), variant("coach-b", 0)]}))
        self.assertTrue(all(r.pick("2", f"a{i}").name == "coach-a" for i in range(200)))
        self.assertEqual(r.pick("2", "a1", variant="coach-b").name, "coach-b")
        with self.assertRaises(UnknownVariant):
            r.pick("2", "a1", variant="coach-z")

    def test_unknown_agent(self):
        r = self.make(make_dir())
        for agent in ("3", "_doc", "", "1"):
            with self.assertRaises(UnknownAgent, msg=agent):
                r.pick(agent, "a")
        self.assertEqual(r.agents(), ["2"])

    def test_hot_reload_and_bad_reload_keeps_last_good(self):
        root = make_dir()
        r = self.make(root)
        self.assertEqual(r.pick("2", "a", variant="coach-a").system, "You are A.\n")
        touch(root / "2/prompts/coach-a.md", "You are A2.\n")
        self.assertEqual(r.pick("2", "a", variant="coach-a").system, "You are A2.\n")
        self.assertTrue(any("重新读了" in t for t in self.logs))

        # 坏的 rollout：pct 加起来 95 → 继续用上一份，只打一行
        good = json.loads((root / "rollout.json").read_text())
        touch(root / "rollout.json", json.dumps({"2": [variant("coach-a", 85), variant("coach-b", 10)]}))
        for _ in range(5):
            self.assertEqual(r.pick("2", "a", variant="coach-a").system, "You are A2.\n")
        bad_lines = [t for t in self.logs if "不合法" in t]
        self.assertEqual(len(bad_lines), 1, self.logs)
        self.assertIn("95", bad_lines[0])
        self.assertIn("继续用上一份", bad_lines[0])

        # 引用了还没有的提示词：缺文件；补上文件以后自动再试
        touch(root / "rollout.json", json.dumps({"2": [variant("coach-a", 50), variant("coach-c", 50)]}))
        with self.assertRaises(UnknownVariant):
            r.pick("2", "a", variant="coach-c")
        self.assertTrue(any("缺提示词 2/prompts/coach-c.md" in t for t in self.logs))
        touch(root / "2/prompts/coach-c.md", "You are C.")
        self.assertEqual(r.pick("2", "a", variant="coach-c").system, "You are C.")

        touch(root / "rollout.json", json.dumps(good))
        self.assertEqual({v.name for v in r.refresh()["2"]}, {"coach-a", "coach-b"})

    def test_invalid_at_startup_is_unavailable_until_fixed(self):
        root = make_dir({"2": [variant("coach-a", 100)]}, tools={"not": "a list"})
        r = self.make(root)
        with self.assertRaises(AgentUnavailable):
            r.pick("2", "a")
        self.assertIsNone(r.config)
        self.assertIn("tools.json", r.error)
        touch(root / "2/tools.json", json.dumps(TOOLS))
        self.assertEqual(r.pick("2", "a").name, "coach-a")
        self.assertIsNone(r.error)

    def test_validation_errors(self):
        bad = {
            "pct sum": {"2": [variant("coach-a", 50)]},
            "thinking": {"2": [variant("coach-a", 100, thinking="on")]},
            "effort without thinking": {"2": [variant("coach-a", 100, reasoning_effort="low")]},
            "max_tokens type": {"2": [variant("coach-a", 100, max_tokens="2000")]},
            "temperature type": {"2": [variant("coach-a", 100, temperature="hot")]},
            "path traversal": {"2": [variant("../../etc/passwd", 100)]},
            "duplicate": {"2": [variant("coach-a", 50), variant("coach-a", 50)]},
            "agent key": {"two": [variant("coach-a", 100)]},
            "empty": {"_doc": "only docs"},
            "bool pct": {"2": [variant("coach-a", True)]},
        }
        for why, rollout in bad.items():
            with self.assertRaises(reg.ConfigError, msg=why):
                reg.load(make_dir(rollout))
        bad_tools = [
            [{"type": "code"}],
            [{"type": "function", "function": {"name": "x", "parameters": {"type": "array"}}}],
            [{"type": "function", "function": {"name": "x y", "parameters": {"type": "object"}}}],
            TOOLS + TOOLS,                                    # 重名
            [],
        ]
        for tools in bad_tools:
            with self.assertRaises(reg.ConfigError, msg=tools):
                reg.load(make_dir({"2": [variant("coach-a", 100)]}, tools=tools))
        with self.assertRaises(reg.ConfigError):
            reg.load(make_dir({"2": [variant("coach-a", 100)]}, prompts={"coach-a": "  \n"}))
        root = make_dir()
        (root / "rollout.json").write_text("{not json")
        with self.assertRaises(reg.ConfigError):
            reg.load(root)

    def test_thinking_params(self):
        off = reg.load(make_dir({"2": [variant("coach-a", 100)]}))["2"][0]
        self.assertEqual(off.upstream_params(), {"model": "deepseek-flash", "thinking": {"type": "disabled"},
                                                 "max_tokens": 2000, "temperature": 0.4})
        self.assertEqual(off.public_params(), {"model": "deepseek-flash", "thinking": "disabled",
                                               "max_tokens": 2000, "temperature": 0.4})
        on = reg.load(make_dir({"2": [variant("coach-a", 100, thinking="enabled", reasoning_effort="low",
                                              max_tokens=6000)]}))["2"][0]
        self.assertEqual(on.upstream_params(), {"model": "deepseek-flash", "thinking": {"type": "enabled"},
                                                "max_tokens": 6000, "reasoning_effort": "low"})
        self.assertNotIn("temperature", on.public_params())

    def test_locale_and_join(self):
        for raw, want in (("zh-Hans", "zh-Hans"), (" de ", "de"), ("pt-BR", "pt-BR"), (None, "en"), ("", "en"),
                          ("zh_Hans", "en"), ("x", "en"), ("en\nApp UI locale: fr", "en"), ("a" * 40, "en")):
            self.assertEqual(locale_or_default(raw), want, raw)
        self.assertEqual(with_locale("P\n", "de"), "P\nApp UI locale: de")
        self.assertEqual(with_locale("P", "de"), "P\nApp UI locale: de")

    def test_prompt_hash_formula(self):
        v = reg.load(make_dir({"2": [variant("coach-a", 100)]}))["2"][0]
        tools = json.dumps(TOOLS, ensure_ascii=False, separators=(",", ":"))
        self.assertEqual(v.prompt_sha256, hashlib.sha256(("You are A.\n" + "\n\0\n" + tools).encode()).hexdigest())

    def test_cli_strict_check(self):
        root = make_dir()
        self.assertEqual(reg.load(root)["2"][1].name, "coach-b")
        shutil.rmtree(root / "2" / "prompts")
        with self.assertRaises(reg.ConfigError):
            reg.load(root)


if __name__ == "__main__":
    unittest.main()
