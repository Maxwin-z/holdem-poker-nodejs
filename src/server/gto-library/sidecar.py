#!/usr/bin/env python3
"""GTO 策略库常驻查询进程 —— 游戏服务器的 Python 边车。

协议：stdin/stdout 逐行 JSON。请求带 id，响应回同一个 id。

    -> {"id":1,"op":"query","flop":"KhQh4h","scenario":"S1","hand":"Ah2h","history":[...]}
    <- {"id":1,"ok":true,"actions":[...],"freqs":[...],"player":"OOP",...}

为什么要有这一层，而不是 Node 直接调 bot.py：
  1. **花色置换必须和牌面一起做**。库里只有 1755 个规范形牌面，真实牌面要先归一。
     归一是一个花色置换 π —— 手牌和转牌必须过同一个 π，否则会静默查到别的手牌：
     KhQh4h 上的 Ah2h 是坚果同花听牌，不置换直接查规范面 KcQc4c 会被当成
     「两张无关红桃」，返回 100% 过牌而不是 15% 下注。两边都不报错，只是答案是错的。
     所以置换在这里做一次，调用方只管传真实牌。
  2. 进程常驻 + LRU 缓存。单棵 S1 树 22MB blob / 0.04s 解析，缓存后查询近乎免费；
     每次决策重开进程则要 0.24s。

用法：`python3 sidecar.py --lib /Volumes/mxSSD/gto-library/v1`
"""

import argparse
import itertools
import json
import os
import sys
import time
from collections import OrderedDict
from pathlib import Path

RANKS = "23456789TJQKA"
SUITS = "cdhs"


def _load_bot_module(pipeline_scripts: str):
    """复用 gto-trainer 的参考实现（Tree/translate），避免二次实现读取器。"""
    sys.path.insert(0, pipeline_scripts)
    import bot  # noqa: E402

    return bot


def parse_flop(f):
    return [(RANKS.index(f[i].upper()), SUITS.index(f[i + 1].lower())) for i in (0, 2, 4)]


def canon_with_perm(flop):
    """真实牌面 → (规范形, 花色置换)。

    置换 perm 是长度 4 的数组，perm[原花色下标] = 新花色下标。
    与 cluster_flops.canon 同一判据（24 种置换下 (rank降序, suit) 字典序最小），
    但额外把置换本身返回出来 —— 参考实现只返回牌面，手牌就无从对齐。
    """
    cards = parse_flop(flop)
    best = None
    best_perm = None
    for perm in itertools.permutations(range(4)):
        mapped = sorted(((r, perm[s]) for r, s in cards), key=lambda x: (-x[0], x[1]))
        key = tuple(mapped)
        if best is None or key < best:
            best, best_perm = key, perm
    return "".join(f"{RANKS[r]}{SUITS[s]}" for r, s in best), list(best_perm)


def apply_perm_card(card, perm):
    """把单张牌过一遍花色置换。'Ah' + π → 'Ac'。"""
    rank = card[0].upper()
    suit = SUITS[perm[SUITS.index(card[1].lower())]]
    return f"{rank}{suit}"


def apply_perm_hand(hand, perm):
    return apply_perm_card(hand[:2], perm) + apply_perm_card(hand[2:], perm)


class Sidecar:
    def __init__(self, lib_dir, pipeline_scripts, cache_size=12):
        self.bot = _load_bot_module(pipeline_scripts)
        self.lib = self.bot.Library(lib_dir)
        self.cache_size = cache_size
        # 覆盖 Library 自带的无上限 dict：常驻进程不能无限吃内存。
        self.lib.cache = _LruDict(cache_size)
        self.meta_cache = {}
        self.stats = {"queries": 0, "errors": 0, "tree_loads": 0}

    def scenario_meta(self, scenario):
        """剧本的求解配置：筹码单位、底池、有效筹码 —— 匹配器要用它判定是否适用。"""
        if scenario in self.meta_cache:
            return self.meta_cache[scenario]
        faces = self.lib.covered(scenario)
        if not faces:
            raise ValueError(f"库里没有 {scenario} 的解")
        tree, _, _ = self.lib.load(faces[0], scenario)
        m = tree.meta
        self.meta_cache[scenario] = {
            "chips_per_bb": m["chips_per_bb"],
            "starting_pot_bb": m["starting_pot_bb"],
            "effective_stack_bb": m["effective_stack_bb"],
            "preflop_line": m["preflop_line"],
            "faces": len(faces),
        }
        return self.meta_cache[scenario]

    def query(self, req):
        flop = req["flop"]
        scenario = req["scenario"]
        canon, perm = canon_with_perm(flop)

        # 手牌与历史里的发牌必须过同一个置换 —— 这是整个边车存在的理由。
        hand = apply_perm_hand(req["hand"], perm)
        history = []
        for step in req.get("history", []):
            if isinstance(step, dict):
                if "card" in step:
                    history.append(apply_perm_card(step["card"], perm))
                else:
                    history.append(step["action"])
            else:
                history.append(step)

        before = len(self.lib.cache)
        r = self.lib.query(canon, scenario, hand, history)
        if len(self.lib.cache) != before:
            self.stats["tree_loads"] += 1

        r["canon_flop"] = canon
        r["perm"] = perm
        r["query_hand"] = hand
        return r

    def combos(self, req):
        """哪些手牌能到达这个剧本 —— 返回的是**真实花色**的组合。

        库里的组合表是规范形的，所以要用置换的逆映射回真实花色。
        发牌时按这个范围抽牌，才不会大量落到范围外（LIBRARY_V1 §4.2）。
        """
        flop, scenario = req["flop"], req["scenario"]
        canon, perm = canon_with_perm(flop)
        tree, _, _ = self.lib.load(canon, scenario)
        if tree is None:
            raise ValueError(f"{flop} / {scenario} 不在库里")
        inverse = [0] * 4
        for original, mapped in enumerate(perm):
            inverse[mapped] = original
        to_real = lambda c: apply_perm_hand(c, inverse)
        return {
            "oop": [to_real(c) for c in tree.combos[0]],
            "ip": [to_real(c) for c in tree.combos[1]],
        }

    def handle(self, req):
        op = req.get("op", "query")
        if op == "ping":
            return {"ok": True, "pong": True, "stats": dict(self.stats)}
        if op == "meta":
            return {"ok": True, "meta": self.scenario_meta(req["scenario"])}
        if op == "stats":
            return {"ok": True, "stats": dict(self.stats)}
        if op == "combos":
            return {"ok": True, **self.combos(req)}
        if op == "query":
            self.stats["queries"] += 1
            r = self.query(req)
            if "error" in r:
                self.stats["errors"] += 1
                return {"ok": False, **r}
            return {"ok": True, **r}
        raise ValueError(f"未知操作 {op}")


class _LruDict(OrderedDict):
    def __init__(self, cap):
        super().__init__()
        self.cap = cap

    def __setitem__(self, k, v):
        super().__setitem__(k, v)
        self.move_to_end(k)
        while len(self) > self.cap:
            self.popitem(last=False)

    def __getitem__(self, k):
        v = super().__getitem__(k)
        self.move_to_end(k)
        return v


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lib", default=os.environ.get("GTO_LIBRARY_DIR",
                                                    "/Volumes/mxSSD/gto-library/v1"))
    ap.add_argument("--pipeline-scripts",
                    default=os.environ.get("GTO_PIPELINE_SCRIPTS",
                                           "/Users/maxwin/workspace/gto-trainer/pipeline/scripts"))
    ap.add_argument("--cache-size", type=int,
                    default=int(os.environ.get("GTO_TREE_CACHE", "12")))
    args = ap.parse_args()

    if not Path(args.lib).is_dir():
        print(json.dumps({"ok": False, "fatal": f"策略库目录不存在：{args.lib}"}), flush=True)
        sys.exit(2)

    sc = Sidecar(args.lib, args.pipeline_scripts, args.cache_size)
    print(json.dumps({"ok": True, "ready": True, "lib": args.lib}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            print(json.dumps({"ok": False, "error": f"报文不是合法 JSON: {e}"}), flush=True)
            continue
        rid = req.get("id")
        t0 = time.time()
        try:
            resp = sc.handle(req)
        except Exception as e:  # 边车不能因为单条查询崩掉，游戏还在跑
            resp = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        resp["id"] = rid
        resp["latency_ms"] = round((time.time() - t0) * 1000, 2)
        print(json.dumps(resp, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
