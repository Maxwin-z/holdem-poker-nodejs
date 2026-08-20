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



RANKS_ALL, SUITS_ALL = "23456789TJQKA", "cdhs"


def card_id(text):
    """'Ah' → postflop-solver 的 Card 编码：rank*4 + suit，c/d/h/s = 0/1/2/3。

    与 vendor/postflop-solver/src/range.rs 的 char_to_suit + rank<<2|suit 一致，
    已用它自己的 doctest（flop_from_str("2c3d4h") == [0,5,10]）对过。
    """
    return RANKS_ALL.index(text[0].upper()) * 4 + SUITS_ALL.index(text[1].lower())


def hand_class(combo):
    """'AcKc' → 'AKs'。花色置换不改变类别，所以这个映射在规范空间里就能做。"""
    high, low = combo[:2], combo[2:]
    if RANKS_ALL.index(high[0].upper()) < RANKS_ALL.index(low[0].upper()):
        high, low = low, high
    if high[0].upper() == low[0].upper():
        return high[0].upper() + low[0].upper()
    return high[0].upper() + low[0].upper() + ("s" if high[1].lower() == low[1].lower() else "o")


def pair_index(a, b):
    """两张牌 → Range::raw_data 的下标（card_pair_to_index，1326 项）。"""
    if a > b:
        a, b = b, a
    return a * (101 - a) // 2 + b - 1


class ReachTracker:
    """沿着实际动作走一遍翻牌树，算出每个组合到达该节点的权重。

    重解**必须**用到达范围，不能用翻前范围：走到转牌时，双方在翻牌上的动作
    已经把各自的范围筛过一轮了。拿翻前范围去解转牌子博弈，等于假装那些动作
    没发生过 —— 和花色不置换、座位对调是同一类静默错误。

    到达权重 = 初始权重 × 该玩家**自己**每个决策点上所选动作的频率。
    对手的动作不乘进来（那是对手的到达概率，不是我方的）；发牌节点则把含有
    该张牌的组合清零。

    ⚠️ 一个刻意的不对称：追踪器走的是**翻译后**的动作（树内档位），而重解拿到
    的是**真实**底池与后手筹码。这正是 LIBRARY_V1 §5.2 说的「当街用映射的策略，
    下一街起用真实数字重解」。
    """

    def __init__(self, tree, bot):
        self.tree = tree
        # bot 模块持有 KIND_* 常量与 translate（动作档位映射），不另起一份实现。
        self.bot = bot

    def weights_at(self, history):
        """返回 (oop_weights, ip_weights)，各 1326 项，未到达处为 0。"""
        tree, bot = self.tree, self.bot
        # 每一方从自己的全范围出发；库导出的组合表就是该剧本的到达范围。
        reach = []
        for side in (0, 1):
            w = [0.0] * 1326
            for combo in tree.combos[side]:
                w[pair_index(card_id(combo[:2]), card_id(combo[2:]))] = 1.0
            reach.append(w)

        node = 0
        for step in history:
            kind = tree.kind(node)
            if kind == bot.KIND_CHANCE:
                card = card_id(step)
                match = [c for lab, c in tree.children(node) if lab == card]
                if not match:
                    raise ValueError(f"节点 {node} 不可能发出 {step}")
                # 发出去的牌把持有它的组合全部清零。
                for side in (0, 1):
                    for a in range(52):
                        if a != card:
                            reach[side][pair_index(card, a)] = 0.0
                node = match[0]
                continue
            if kind != bot.KIND_PLAYER:
                raise ValueError(f"节点 {node} 已是终局，无法继续 {step}")
            actions = tree.actions(node)
            idx, _ = bot.translate(step, actions)
            if idx is None:
                raise ValueError(f"节点 {node} 无法映射动作 {step}")
            player = tree.player(node)
            # 只有行动方的范围被自己的动作频率筛选。
            for combo in tree.combos[player]:
                slot = pair_index(card_id(combo[:2]), card_id(combo[2:]))
                if reach[player][slot] <= 0:
                    continue
                f = tree.freqs(node, combo)
                reach[player][slot] *= f[idx] if f else 0.0
            node = tree.children(node)[idx][1]
        return reach, node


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

    def weights(self, req):
        """到达范围：给牌面+剧本+动作历史，返回双方每个组合的到达权重。

        坐标系是**规范形**（牌面已归一）—— 重解也在规范空间里做，缓存因此能
        让同构的真实牌面共用一个解，而且不需要任何反向映射。
        """
        canon, perm = canon_with_perm(req["flop"])
        tree, _, _ = self.lib.load(canon, req["scenario"])
        if tree is None:
            raise ValueError(f"{req['flop']} / {req['scenario']} 不在库里")
        history = []
        for step in req.get("history", []):
            if isinstance(step, dict):
                history.append(apply_perm_card(step["card"], perm)
                               if "card" in step else step["action"])
            else:
                history.append(step)
        reach, node = ReachTracker(tree, self.bot).weights_at(history)
        return {
            "canon_flop": canon,
            "perm": perm,
            "node": node,
            "oop": reach[0],
            "ip": reach[1],
            "oop_sum": sum(reach[0]),
            "ip_sum": sum(reach[1]),
        }

    def strategy(self, req):
        """整条到达范围在这个节点上的策略，按 169 个手牌类别聚合。

        为什么按**类别**而不是按组合返回：花色置换保持手牌类别不变
        （AcKc 换个花色还是 AKs，对子还是对子），所以类别粒度上根本不需要
        逆置换 —— 边车存在的那个理由在这里不适用。顺带把 1326×n 个浮点数
        压成 169×n，前端画的本来也是 13×13 的表。

        频率按**到达权重**加权：一个类别里的四个同花组合未必都还在范围里，
        把它们等权平均会让已经被前面几条街筛掉的组合重新有发言权。
        """
        canon, perm = canon_with_perm(req["flop"])
        tree, _, _ = self.lib.load(canon, req["scenario"])
        if tree is None:
            raise ValueError(f"{req['flop']} / {req['scenario']} 不在库里")
        history = []
        for step in req.get("history", []):
            if isinstance(step, dict):
                history.append(apply_perm_card(step["card"], perm)
                               if "card" in step else step["action"])
            else:
                history.append(step)
        reach, node = ReachTracker(tree, self.bot).weights_at(history)
        if tree.kind(node) != self.bot.KIND_PLAYER:
            raise ValueError(f"节点 {node} 不是决策点，没有策略可取")

        player = tree.player(node)
        actions = tree.actions(node)
        cells = {}
        for combo in tree.combos[player]:
            weight = reach[player][pair_index(card_id(combo[:2]), card_id(combo[2:]))]
            if weight <= 0:
                continue
            freqs = tree.freqs(node, combo)
            if not freqs:
                continue
            cell = cells.get(hand_class(combo))
            if cell is None:
                cell = {"combos": 0, "weight": 0.0, "freqs": [0.0] * len(actions)}
                cells[hand_class(combo)] = cell
            cell["combos"] += 1
            cell["weight"] += weight
            for i, f in enumerate(freqs):
                cell["freqs"][i] += weight * f

        return {
            "canon_flop": canon,
            "node": node,
            "player": "OOP" if player == 0 else "IP",
            "actions": actions,
            "cells": [
                {
                    "hand": hand,
                    "combos": cell["combos"],
                    "weight": round(cell["weight"], 6),
                    "freqs": [round(f / cell["weight"], 6) for f in cell["freqs"]],
                }
                for hand, cell in sorted(cells.items())
            ],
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
        if op == "weights":
            return {"ok": True, **self.weights(req)}
        if op == "strategy":
            return {"ok": True, **self.strategy(req)}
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
