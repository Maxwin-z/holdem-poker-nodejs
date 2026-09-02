#!/usr/bin/env python3
"""单挑 100bb 翻前范围：用我们自己的翻后求解器做不动点迭代。

翻前树（不含跛入）：
    SB: 加注到 2.5bb / 弃牌
    BB: 弃牌 / 跟注 / 3-bet 到 10bb
    SB: 弃牌 / 跟注 / 4-bet 到 22bb
    BB: 弃牌 / 跟注 / 全下 100bb
    SB: 弃牌 / 跟注全下
三棵翻后树（T1 单加注池 5/97.5，T2 3-bet 池 20/90，T3 4-bet 池 44/78）由 gto-trainer 流水线
在一组固定的翻牌样本上求解，**每个手牌类别都放进范围**（范围外的手牌给极小权重），所以
每一手牌在每个翻后入口都有自己的 EV。翻前每个节点的动作 EV 由这些翻后 EV、对手翻前策略
（含牌除）和全下权益矩阵组合而成；每轮把每手牌向最优回应移动一半（阻尼虚拟对局）。

用法：
    python3 hu-preflop.py --flops 20 --rounds 3 --out <dir>
    python3 hu-preflop.py --report <dir>/round-N.json          # 只打印表
产物：<dir>/round-N.json（五个节点的逐手频率 + 汇总）、<dir>/flops.txt、求解输出 <dir>/solve/rN/。
"""
import argparse
import itertools
import json
import os
import random
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
PIPELINE = Path(os.environ.get("GTO_PIPELINE", Path.home() / "workspace/gto-trainer/pipeline"))
BIN = PIPELINE / "target/release/gto-pipeline"
sys.path.insert(0, str(PIPELINE / "scripts"))
import cluster_flops as cf  # noqa: E402  (canon / canon_str)

RANKS = "23456789TJQKA"
CLASSES = [RANKS[i] * 2 for i in range(12, -1, -1)]
for i in range(12, -1, -1):
    for j in range(i - 1, -1, -1):
        CLASSES.append(RANKS[i] + RANKS[j] + "s")
        CLASSES.append(RANKS[i] + RANKS[j] + "o")
CIDX = {c: k for k, c in enumerate(CLASSES)}

OPEN, THREE, FOUR, JAM = 2.5, 10.0, 22.0, 100.0
NODES = {
    "sb_open": ("fold", "raise"),
    "bb_vs_open": ("fold", "call", "3bet"),
    "sb_vs_3bet": ("fold", "call", "4bet"),
    "bb_vs_4bet": ("fold", "call", "jam"),
    "sb_vs_jam": ("fold", "call"),
}
TREES = {
    # id: (pot, eff, flop sizes, turn, river, oop reach, ip reach)
    "T1": (5.0, 97.5, "33%, 75%", "75%", "75%"),
    "T2": (20.0, 90.0, "33%, 66%", "66%", "66%"),
    "T3": (44.0, 78.0, "33%, 66%", "66%", "66%"),
}


def combos_of(cls):
    r1, r2 = RANKS.index(cls[0]), RANKS.index(cls[1])
    if r1 == r2:
        return [(r1 * 4 + a, r1 * 4 + b) for a in range(4) for b in range(a + 1, 4)]
    if cls[2] == "s":
        return [(r1 * 4 + s, r2 * 4 + s) for s in range(4)]
    return [(r1 * 4 + a, r2 * 4 + b) for a in range(4) for b in range(4) if a != b]


COMBOS = {c: combos_of(c) for c in CLASSES}
NCOMB = {c: len(v) for c, v in COMBOS.items()}


def pair_weights():
    """W[h][v] = h 与 v 不冲突的组合对数（翻前牌除）。"""
    W = [[0] * len(CLASSES) for _ in CLASSES]
    for i, h in enumerate(CLASSES):
        for j, v in enumerate(CLASSES):
            n = 0
            for a in COMBOS[h]:
                for b in COMBOS[v]:
                    if a[0] != b[0] and a[0] != b[1] and a[1] != b[0] and a[1] != b[1]:
                        n += 1
            W[i][j] = n
    return W


def cls_of_combo(combo):
    a, b = combo[:2], combo[2:]
    ra, rb = RANKS.index(a[0]), RANKS.index(b[0])
    hi, lo = (a, b) if ra >= rb else (b, a)
    if hi[0] == lo[0]:
        return hi[0] + lo[0]
    return hi[0] + lo[0] + ("s" if a[1] == b[1] else "o")


# ---------------------------------------------------------------- ranges
def expand(s):
    out = set()
    for t in [x.strip() for x in s.split(",") if x.strip()]:
        if "-" in t and t[0] == t[1]:
            a, b = t.split("-")
            hi, lo = RANKS.index(a[0]), RANKS.index(b[0])
            for i in range(min(hi, lo), max(hi, lo) + 1):
                out.add(RANKS[i] * 2)
        elif t.endswith("+"):
            b = t[:-1]
            if b[0] == b[1]:
                for i in range(RANKS.index(b[0]), 13):
                    out.add(RANKS[i] * 2)
            else:
                hi, lo = RANKS.index(b[0]), RANKS.index(b[1])
                for i in range(lo, hi):
                    out.add(b[0] + RANKS[i] + b[2])
        else:
            out.add(t)
    return out


def initial_strategy():
    """起点：库 S1/S2/S3 用的 overlay 图表（scenarios.rs 常量）。"""
    sb_rfi = expand("22+, A2s+, K2s+, Q2s+, J2s+, T2s+, 92s+, 82s+, 72s+, 62s+, 52s+, 42s+, 32s, A2o+, K4o+, Q6o+, J7o+, T7o+, 97o+, 86o+, 76o, 65o, 54o")
    bb_3bet = expand("99+, ATs+, KJs, KQs, QJs, JTs, T9s, AQo+, A5s, A4s, A3s, 76s, 65s, 54s")
    bb_call = expand("88-22, A2s+, K2s+, Q2s+, J2s+, T2s+, 92s+, 82s+, 72s+, 62s+, 52s+, 42s+, 32s, A2o+, K5o+, Q7o+, J7o+, T7o+, 97o+, 87o, 76o") - bb_3bet
    sb_4bet = expand("QQ+, AKs, AKo, A5s, A4s, A3s")
    sb_call = expand("JJ-22, A2s+, K5s+, Q8s+, J8s+, T7s+, 97s+, 87s, 76s, 65s, 54s, A9o+, KTo+, QJo") - sb_4bet
    bb_jam = expand("QQ+, AKs, AKo")
    bb_call4 = expand("JJ, AQs")
    sb_call_jam = expand("QQ+, AKs, AKo")

    def pick(sets):
        out = {}
        for c in CLASSES:
            for action, s in sets:
                if c in s:
                    out[c] = {action: 1.0}
                    break
            else:
                out[c] = {"fold": 1.0}
        return out

    return {
        "sb_open": pick([("raise", sb_rfi)]),
        "bb_vs_open": pick([("3bet", bb_3bet), ("call", bb_call)]),
        "sb_vs_3bet": pick([("4bet", sb_4bet), ("call", sb_call)]),
        "bb_vs_4bet": pick([("jam", bb_jam), ("call", bb_call4)]),
        "sb_vs_jam": pick([("call", sb_call_jam)]),
    }


def prob(strategy, node, cls, action):
    return strategy[node][cls].get(action, 0.0)


def reach_ranges(strategy):
    """三棵树的到达范围（类别 → 到达概率）。"""
    A, B, C, D = (strategy[n] for n in ("sb_open", "bb_vs_open", "sb_vs_3bet", "bb_vs_4bet"))
    g = lambda s, c, a: s[c].get(a, 0.0)
    return {
        "T1": ({c: g(B, c, "call") for c in CLASSES}, {c: g(A, c, "raise") for c in CLASSES}),
        "T2": ({c: g(B, c, "3bet") for c in CLASSES}, {c: g(A, c, "raise") * g(C, c, "call") for c in CLASSES}),
        "T3": ({c: g(B, c, "3bet") * g(D, c, "call") for c in CLASSES}, {c: g(A, c, "raise") * g(C, c, "4bet") for c in CLASSES}),
    }


def range_string(reach):
    """每个类别都在范围里：真实到达权重，或一个不扭曲对手策略的极小权重。"""
    mass = sum(w * NCOMB[c] for c, w in reach.items())
    eps = max(0.001, 0.02 * mass / 1326)
    return ", ".join(f"{c}:{max(w, eps):.4f}" for c, w in reach.items())


def write_scenarios(path, strategy):
    ranges = reach_ranges(strategy)
    scen = []
    for tid, (pot, eff, fs, ts, rs) in TREES.items():
        oop, ip = ranges[tid]
        scen.append({
            "id": tid, "description": f"HU preflop fixed point {tid}", "preflop_line": tid,
            "pot_bb": pot, "eff_bb": eff, "oop_range": range_string(oop), "ip_range": range_string(ip),
            "flop_sizes": [fs, "2.5x"], "turn_sizes": [ts, "2.5x"], "river_sizes": [rs, "2.5x"],
        })
    path.write_text(json.dumps({"scenarios": scen}, ensure_ascii=False))


# ---------------------------------------------------------------- flops
def sample_flops(n, seed):
    deck = [(r, s) for r in range(13) for s in range(4)]
    weights = defaultdict(int)
    for combo in itertools.combinations(deck, 3):
        weights[cf.canon_str(cf.canon(combo))] += 1
    keys = sorted(weights)
    rng = random.Random(seed)
    chosen = []
    pool = dict(weights)
    for _ in range(n):
        total = sum(pool.values())
        x = rng.random() * total
        acc = 0.0
        for k in keys:
            if k not in pool:
                continue
            acc += pool[k]
            if acc >= x:
                chosen.append(k)
                del pool[k]
                break
    return chosen


# ---------------------------------------------------------------- solving
def solve_tree(scen_file, tid, flop, out_dir, target, log, threads=None):
    out = out_dir / f"{flop}_{tid}.json"
    if out.exists():
        return out
    cmd = [str(BIN), "solve", "--scenario-file", str(scen_file), "--flop", flop, "--scenario", tid,
           "--out", str(out_dir), "--target-pct", str(target), "--compression", "on", "--force"]
    env = dict(os.environ)
    if threads:
        env["RAYON_NUM_THREADS"] = str(threads)
    t0 = time.time()
    with open(log, "a") as lf:
        r = subprocess.run(cmd, cwd=PIPELINE, stdout=lf, stderr=subprocess.STDOUT, env=env)
    if r.returncode != 0 or not out.exists():
        raise RuntimeError(f"solve failed: {tid} {flop} (see {log})")
    print(f"    {tid} {flop} {time.time() - t0:.0f}s", flush=True)
    return out


def solve_all(scen, flops, sdir, target, log, jobs=1, threads=None, reverse=False):
    """按 (翻牌, 树) 逐个求解；jobs>1 时并行，每个求解用 threads 个线程（云机多核用）。

    reverse=True 让第二台机器从任务表尾部往前解；两台机器的 solve 目录由外部脚本
    互相同步，已存在的文件直接跳过，于是两台在中间会合，各解一半。
    """
    tasks = [(f, tid) for f in flops for tid in TREES]
    if reverse:
        tasks.reverse()
    paths = {tid: {} for tid in TREES}
    if jobs <= 1:
        for f, tid in tasks:
            paths[tid][f] = solve_tree(scen, tid, f, sdir, target, log, threads)
    else:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=jobs) as pool:
            futs = {pool.submit(solve_tree, scen, tid, f, sdir, target, log, threads): (f, tid) for f, tid in tasks}
            for fut, (f, tid) in futs.items():
                paths[tid][f] = fut.result()
    return {tid: [paths[tid][f] for f in flops] for tid in TREES}


def tree_evs(json_path):
    """类别 → (oop EV, ip EV)：每个未被牌除的组合等权。"""
    d = json.loads(Path(json_path).read_text())
    r = d["root"]
    n = len(r["combos"])
    oop = [sum(r["strategy"][a][i] * r["ev_bb"][a][i] for a in range(len(r["ev_bb"]))) for i in range(n)]
    agg_o, agg_i = defaultdict(list), defaultdict(list)
    for c, e in zip(r["combos"], oop):
        agg_o[cls_of_combo(c)].append(e)
    for c, e in zip(r["ip_combos"], r["ip_ev_bb"]):
        agg_i[cls_of_combo(c)].append(e)
    return ({k: sum(v) / len(v) for k, v in agg_o.items()}, {k: sum(v) / len(v) for k, v in agg_i.items()},
            d["checks"]["ev_conservation_ok"])


def average_evs(paths):
    """跨翻牌等权平均（翻牌按发牌概率抽样，所以等权就是正确的权重）。"""
    so, si, cnt_o, cnt_i = defaultdict(float), defaultdict(float), defaultdict(int), defaultdict(int)
    for p in paths:
        o, i, ok = tree_evs(p)
        if not ok:
            print(f"    warning: EV conservation failed in {p}")
        for k, v in o.items():
            so[k] += v
            cnt_o[k] += 1
        for k, v in i.items():
            si[k] += v
            cnt_i[k] += 1
    return ({k: so[k] / cnt_o[k] for k in so}, {k: si[k] / cnt_i[k] for k in si})


# ---------------------------------------------------------------- preflop EVs
class Model:
    def __init__(self, strategy, evs, eq, W):
        self.s, self.evs, self.eq, self.W = strategy, evs, eq, W

    def posterior(self, h, cond):
        """对手拿 v 的概率，给定英雄 h（牌除）和对手已做的动作概率 cond(v)。"""
        hi = CIDX[h]
        w = [self.W[hi][CIDX[v]] * cond(v) for v in CLASSES]
        tot = sum(w)
        return [x / tot for x in w] if tot > 0 else [0.0] * len(CLASSES)

    def eq_vs(self, h, post):
        hi = CIDX[h]
        return sum(p * self.eq[hi][CIDX[v]] for v, p in zip(CLASSES, post))

    # ---- SB nodes (bottom-up) ----
    def sb_vs_jam(self, h):
        B, D = self.s["bb_vs_open"], self.s["bb_vs_4bet"]
        post = self.posterior(h, lambda v: B[v].get("3bet", 0) * D[v].get("jam", 0))
        return {"fold": -FOUR, "call": self.eq_vs(h, post) * 2 * JAM - JAM}

    def sb_vs_3bet(self, h, e_jam):
        B, D = self.s["bb_vs_open"], self.s["bb_vs_4bet"]
        E1o, E1i = self.evs["T2"]
        E3o, E3i = self.evs["T3"]
        post = self.posterior(h, lambda v: B[v].get("3bet", 0))
        jam_val = e_jam["call"] * self.s["sb_vs_jam"][h].get("call", 0) + e_jam["fold"] * self.s["sb_vs_jam"][h].get("fold", 0)
        # 4-bet：BB 弃 → +10；跟 → T3；全下 → SB 当前的应对
        v4 = 0.0
        for v, p in zip(CLASSES, post):
            v4 += p * (D[v].get("fold", 0) * THREE + D[v].get("call", 0) * (E3i[h] - FOUR) + D[v].get("jam", 0) * jam_val)
        return {"fold": -OPEN, "call": E1i[h] - THREE, "4bet": v4}

    def sb_open(self, h, e3):
        B = self.s["bb_vs_open"]
        E1o, E1i = self.evs["T1"]
        C = self.s["sb_vs_3bet"][h]
        v3 = sum(C.get(a, 0) * e3[a] for a in e3)
        post = self.posterior(h, lambda v: 1.0)
        vr = 0.0
        for v, p in zip(CLASSES, post):
            vr += p * (B[v].get("fold", 0) * 1.0 + B[v].get("call", 0) * (E1i[h] - OPEN) + B[v].get("3bet", 0) * v3)
        return {"fold": -0.5, "raise": vr}

    # ---- BB nodes ----
    def bb_vs_4bet(self, h):
        A, C, E = self.s["sb_open"], self.s["sb_vs_3bet"], self.s["sb_vs_jam"]
        E3o, E3i = self.evs["T3"]
        post = self.posterior(h, lambda v: A[v].get("raise", 0) * C[v].get("4bet", 0))
        vj = 0.0
        hi = CIDX[h]
        for v, p in zip(CLASSES, post):
            vj += p * (E[v].get("fold", 0) * FOUR + E[v].get("call", 0) * (self.eq[hi][CIDX[v]] * 2 * JAM - JAM))
        return {"fold": -THREE, "call": E3o[h] - FOUR, "jam": vj}

    def bb_vs_open(self, h, e4):
        A, C = self.s["sb_open"], self.s["sb_vs_3bet"]
        E1o, E1i = self.evs["T1"]
        E2o, E2i = self.evs["T2"]
        D = self.s["bb_vs_4bet"][h]
        vd = sum(D.get(a, 0) * e4[a] for a in e4)
        post = self.posterior(h, lambda v: A[v].get("raise", 0))
        v3 = 0.0
        for v, p in zip(CLASSES, post):
            v3 += p * (C[v].get("fold", 0) * OPEN + C[v].get("call", 0) * (E2o[h] - THREE) + C[v].get("4bet", 0) * vd)
        return {"fold": -1.0, "call": E1o[h] - OPEN, "3bet": v3}

    def action_values(self):
        out = {n: {} for n in NODES}
        for h in CLASSES:
            e_jam = self.sb_vs_jam(h)
            out["sb_vs_jam"][h] = e_jam
            e3 = self.sb_vs_3bet(h, e_jam)
            out["sb_vs_3bet"][h] = e3
            out["sb_open"][h] = self.sb_open(h, e3)
            e4 = self.bb_vs_4bet(h)
            out["bb_vs_4bet"][h] = e4
            out["bb_vs_open"][h] = self.bb_vs_open(h, e4)
        return out


def inner_equilibrium(evs, eq, W, ranges, iters=3000):
    """翻前小博弈的均衡（CFR+）。

    翻后入口的收益不是常数：一轮里对手范围一变，同一手牌的翻后 EV 就变。
    这里把每棵树每一边解出来的逐手 EV 拆成「对当前对手范围的全下权益的线性函数 +
    该手牌的残差」：残差保留求解器给这手牌的可玩性（同花连牌比权益值钱、OOP 折价），
    线性部分随对手范围实时变化（BB 3-bet 杂牌变多，SB 跟注牌的权益和 EV 就同步上升）。
    在解算时用的范围上，模型值与求解值完全相等。
    """
    import numpy as np

    n = len(CLASSES)
    arr = lambda d: np.array([d.get(c, 0.0) for c in CLASSES])
    M = np.array(W, dtype=float)          # M[h, v]：SB 拿 h、BB 拿 v 的组合对数
    EQ = np.array(eq, dtype=float)        # EQ[h, v]：h 对 v 的全下权益
    MT, EQT = M.T.copy(), EQ.T.copy()     # BB 视角（v 行 h 列）；EQT 仍是 SB 的权益
    EQB = 1.0 - EQT                       # BB 自己的权益（v 对 h）
    SD = 2 * JAM * EQ - JAM               # SB 全下摊牌净收益
    SDT = JAM - 2 * JAM * EQT             # BB 视角（v 行 h 列）
    NC = np.array([NCOMB[c] for c in CLASSES], dtype=float)

    def eq_vs(Mx, EQx, reach):
        """每手牌对「对手到达范围」的权益（含牌除）；范围为空时退回对随机牌。"""
        w = Mx * reach[None, :]
        tot = w.sum(1)
        full = (Mx * EQx).sum(1) / Mx.sum(1)
        return np.where(tot > 1e-9, (w * EQx).sum(1) / np.maximum(tot, 1e-12), full)

    class Tree:
        """一棵树两边共用的入口模型，守恒：E_ip(e) + E_oop(1−e) = 底池 对任意 e 成立。

        E_ip(h) = a + b·eq_ip(h) + r_ip(h)，E_oop(v) = (pot − b − a) + b·eq_oop(v) + r_oop(v)。
        a、b 只用**真正在范围里**的手牌拟合（按到达权重加权）；残差也按到达权重打折：
        范围外手牌的求解 EV 是对一个没防备它的对手的最优回应，系统性偏高（4-bet 池里
        高 12bb），不能当均衡值用，所以它们只拿模型值，进入范围后残差再逐渐生效。
        两边各自单独拟合会让杂牌对杂牌时两边 EV 之和超过底池，翻前就人人都想进池。
        """

        def __init__(self, pot, ev_oop, ev_ip, oop_reach, ip_reach):
            self.pot = pot
            Ei, Eo = arr(ev_ip), arr(ev_oop)
            e_ip0, e_oop0 = eq_vs(M, EQ, oop_reach), eq_vs(MT, EQB, ip_reach)
            w_ip, w_oop = NC * np.minimum(1.0, ip_reach), NC * np.minimum(1.0, oop_reach)
            rows = np.vstack([np.column_stack([np.ones(n), e_ip0]), np.column_stack([-np.ones(n), e_oop0 - 1.0])])
            y = np.concatenate([Ei, Eo - pot])
            w = np.sqrt(np.concatenate([w_ip, w_oop]))
            (self.a, self.b), *_ = np.linalg.lstsq(rows * w[:, None], y * w, rcond=None)
            self.ao = pot - self.b - self.a
            self.r_ip = (Ei - (self.a + self.b * e_ip0)) * np.minimum(1.0, ip_reach)
            self.r_oop = (Eo - (self.ao + self.b * e_oop0)) * np.minimum(1.0, oop_reach)

        def ip(self, opp_reach):
            return self.a + self.b * eq_vs(M, EQ, opp_reach) + self.r_ip

        def oop(self, opp_reach):
            return self.ao + self.b * eq_vs(MT, EQB, opp_reach) + self.r_oop

    trees = {}
    for tid, pot in (("T1", 5.0), ("T2", 20.0), ("T3", 44.0)):
        oop_reach, ip_reach = (arr(x) for x in ranges[tid])
        trees[tid] = Tree(pot, evs[tid][0], evs[tid][1], oop_reach, ip_reach)
    T1, T2, T3 = trees["T1"], trees["T2"], trees["T3"]
    print("  terminal fit (a_ip, a_oop, slope per unit equity): " + ", ".join(
        f"{tid} ({t.a:.2f}, {t.ao:.2f}, {t.b:.1f})" for tid, t in trees.items()))

    def uniform(k):
        return np.full((n, k), 1.0 / k)

    A, B, C, D, E = uniform(2), uniform(3), uniform(3), uniform(3), uniform(2)
    RA, RB, RC, RD, RE = (np.zeros_like(x) for x in (A, B, C, D, E))
    SA, SB_, SC, SD_, SE = (np.zeros_like(x) for x in (A, B, C, D, E))

    def rm_plus(R, cv, sigma):
        v = (sigma * cv).sum(1, keepdims=True)
        R = np.maximum(R + cv - v, 0.0)
        pos = R.sum(1, keepdims=True)
        k = R.shape[1]
        return R, np.where(pos > 0, R / np.maximum(pos, 1e-12), 1.0 / k)

    for t in range(1, iters + 1):
        # 翻后入口 EV 随当前对手范围更新
        E1i, E1o = T1.ip(B[:, 1]), T1.oop(A[:, 1])
        E2i, E2o = T2.ip(B[:, 2]), T2.oop(A[:, 1] * C[:, 1])
        E3i, E3o = T3.ip(B[:, 2] * D[:, 1]), T3.oop(A[:, 1] * C[:, 2])
        # ---- SB：矩阵行 h，列 v ----
        P5 = E[:, 1, None] * SD + E[:, 0, None] * (-FOUR)
        P4 = D[None, :, 0] * THREE + D[None, :, 1] * (E3i[:, None] - FOUR) + D[None, :, 2] * P5
        P3 = C[:, 0, None] * (-OPEN) + C[:, 1, None] * (E2i[:, None] - THREE) + C[:, 2, None] * P4
        P1 = B[None, :, 0] * 1.0 + B[None, :, 1] * (E1i[:, None] - OPEN) + B[None, :, 2] * P3
        w1 = M
        cvA = np.stack([-0.5 * w1.sum(1), (w1 * P1).sum(1)], 1)
        w3 = M * B[None, :, 2]
        cvC = np.stack([-OPEN * w3.sum(1), (E2i - THREE) * w3.sum(1), (w3 * P4).sum(1)], 1)
        w5 = M * B[None, :, 2] * D[None, :, 2]
        cvE = np.stack([-FOUR * w5.sum(1), (w5 * SD).sum(1)], 1)
        # ---- BB：矩阵行 v，列 h ----
        Q5 = E[None, :, 0] * FOUR + E[None, :, 1] * SDT
        Q4 = D[:, 0, None] * (-THREE) + D[:, 1, None] * (E3o[:, None] - FOUR) + D[:, 2, None] * Q5
        Q3 = C[None, :, 0] * OPEN + C[None, :, 1] * (E2o[:, None] - THREE) + C[None, :, 2] * Q4
        w2 = MT * A[None, :, 1]
        cvB = np.stack([-1.0 * w2.sum(1), (E1o - OPEN) * w2.sum(1), (w2 * Q3).sum(1)], 1)
        w4 = MT * A[None, :, 1] * C[None, :, 2]
        cvD = np.stack([-THREE * w4.sum(1), (E3o - FOUR) * w4.sum(1), (w4 * Q5).sum(1)], 1)
        # 平均策略按自身到达概率和迭代序号加权（线性平均）
        reachA, reachC, reachE = 1.0, A[:, 1], A[:, 1] * C[:, 2]
        reachB, reachD = 1.0, B[:, 2]
        SA += t * reachA * A
        SC += t * reachC[:, None] * C
        SE += t * reachE[:, None] * E
        SB_ += t * reachB * B
        SD_ += t * reachD[:, None] * D
        RA, A = rm_plus(RA, cvA, A)
        RC, C = rm_plus(RC, cvC, C)
        RE, E = rm_plus(RE, cvE, E)
        RB, B = rm_plus(RB, cvB, B)
        RD, D = rm_plus(RD, cvD, D)

    def avg(S, cur):
        tot = S.sum(1, keepdims=True)
        return np.where(tot > 1e-9, S / np.maximum(tot, 1e-12), cur)

    out = {}
    for node, S, cur in (("sb_open", SA, A), ("bb_vs_open", SB_, B), ("sb_vs_3bet", SC, C), ("bb_vs_4bet", SD_, D), ("sb_vs_jam", SE, E)):
        sig = avg(S, cur)
        out[node] = {h: {a: float(p) for a, p in zip(NODES[node], sig[i]) if p > 1e-6} for i, h in enumerate(CLASSES)}
    return out


def blend(strategy, target, damping):
    """向本轮均衡移动 damping 的比例；返回新策略和每个节点移动的组合质量比例。"""
    new, moved = {}, {}
    for node, actions in NODES.items():
        new[node] = {}
        m = 0.0
        for h in CLASSES:
            old, tgt = strategy[node][h], target[node][h]
            nxt = {a: (1 - damping) * old.get(a, 0.0) + damping * tgt.get(a, 0.0) for a in actions}
            nxt = {a: p for a, p in nxt.items() if p > 1e-9}
            m += NCOMB[h] * sum(abs(nxt.get(a, 0) - old.get(a, 0)) for a in actions) / 2
            new[node][h] = nxt
        moved[node] = m / 1326
    return new, moved


def reach_of(strategy, node, h):
    """英雄拿 h 到达该节点的概率（只含自己的先前动作；对手的动作是条件）。"""
    A, B, C = strategy["sb_open"], strategy["bb_vs_open"], strategy["sb_vs_3bet"]
    if node == "sb_vs_3bet":
        return A[h].get("raise", 0.0)
    if node == "sb_vs_jam":
        return A[h].get("raise", 0.0) * C[h].get("4bet", 0.0)
    if node == "bb_vs_4bet":
        return B[h].get("3bet", 0.0)
    return 1.0


def summarize(strategy, values=None):
    """每个节点的动作占比：按到达该节点的手牌加权（没到达的手牌的策略无意义）。"""
    lines = []
    for node, actions in NODES.items():
        tot = {a: 0.0 for a in actions}
        mass = 0.0
        for h in CLASSES:
            w = NCOMB[h] * reach_of(strategy, node, h)
            mass += w
            for a, p in strategy[node][h].items():
                tot[a] += p * w
        parts = "  ".join(f"{a} {100 * tot[a] / max(mass, 1e-9):5.1f}%" for a in actions)
        lines.append(f"  {node:12s} {parts}   (到达 {100 * mass / 1326:.1f}% 手牌)")
    return "\n".join(lines)


def chart(strategy, node, action, threshold=0.5):
    return [h for h in CLASSES if strategy[node][h].get(action, 0) >= threshold]


def run(args):
    out = Path(args.out).resolve()        # 求解器在流水线目录里运行，路径必须是绝对的
    out.mkdir(parents=True, exist_ok=True)
    eq_path = Path(args.equity).resolve()
    eqd = json.loads(eq_path.read_text())
    eq_idx = {c: k for k, c in enumerate(eqd["classes"])}
    eq = [[eqd["equity"][eq_idx[h]][eq_idx[v]] for v in CLASSES] for h in CLASSES]
    W = pair_weights()

    flops_file = out / "flops.txt"
    if flops_file.exists():
        flops = flops_file.read_text().split()
    else:
        flops = sample_flops(args.flops, args.seed)
        flops_file.write_text("\n".join(flops) + "\n")
    print(f"flops ({len(flops)}): {' '.join(flops)}")

    start = 0
    strategy = initial_strategy()
    for k in range(args.rounds + 1):
        p = out / f"round-{k}.json"
        if p.exists():
            strategy = json.loads(p.read_text())["strategy"]
            start = k + 1
    if start > 0:
        print(f"resuming after round {start - 1}")
    log = out / "solve.log"

    for k in range(start, args.rounds + 1):
        print(f"\n=== round {k} ===\n{summarize(strategy)}", flush=True)
        scen = out / f"scenarios-r{k}.json"
        write_scenarios(scen, strategy)
        sdir = out / "solve" / f"r{k}"
        sdir.mkdir(parents=True, exist_ok=True)
        paths = solve_all(scen, flops, sdir, args.target, log, args.jobs, args.threads, args.reverse)
        evs = {tid: average_evs(paths[tid]) for tid in TREES}
        equilibrium = inner_equilibrium(evs, eq, W, reach_ranges(strategy), iters=args.iters)
        new, moved = blend(strategy, equilibrium, args.damping)
        values = Model(new, evs, eq, W).action_values()   # 新策略下各手牌的动作 EV，供报告
        record = {
            "round": k, "flops": flops, "target_pct": args.target, "damping": args.damping,
            "strategy_before": strategy, "equilibrium": equilibrium, "strategy": new, "moved": moved,
            "values": values, "evs": {tid: {"oop": evs[tid][0], "ip": evs[tid][1]} for tid in evs},
            "summary_equilibrium": summarize(equilibrium), "summary_after": summarize(new),
        }
        (out / f"round-{k}.json").write_text(json.dumps(record, ensure_ascii=False))
        print(f"equilibrium under this round's postflop EVs:\n{summarize(equilibrium)}")
        print(f"moved mass per node: " + ", ".join(f"{n} {100 * m:.1f}%" for n, m in moved.items()))
        print(f"after blend:\n{summarize(new)}", flush=True)
        strategy = new
        if max(moved.values()) < args.stop:
            print("converged")
            break


def report(path, key="strategy"):
    d = json.loads(Path(path).read_text())
    s = d[key]
    print(f"round {d['round']}  flops {len(d['flops'])}  moved " + ", ".join(f"{n} {100 * m:.1f}%" for n, m in d["moved"].items()))
    print(summarize(s))
    for node, actions in NODES.items():
        for a in actions:
            if a == "fold":
                continue
            reached = [h for h in CLASSES if reach_of(s, node, h) >= 0.2]
            hs = [h for h in reached if s[node][h].get(a, 0) >= 0.5]
            mixed = [f"{h}:{s[node][h].get(a, 0):.0%}" for h in reached if 0.15 <= s[node][h].get(a, 0) < 0.5]
            print(f"\n[{node} · {a}] ({len(hs)} 类 ≥50%): {' '.join(hs)}")
            if mixed:
                print(f"   混合 15–50%: {' '.join(mixed)}")


APP_KEYS = {
    # 翻前节点 → 桌上图表的键（单挑 BTN 按 SB 表查）与动作名映射
    "sb_open": ("SB-RFI", {"raise": "raise"}),
    "bb_vs_open": ("BB-vs-open-SB", {"call": "call", "3bet": "raise"}),
    "sb_vs_3bet": ("SB-vs-3bet-BB", {"call": "call", "4bet": "raise"}),
    "bb_vs_4bet": ("BB-vs-4bet-SB", {"call": "call", "jam": "allin"}),
    "sb_vs_jam": ("SB-vs-5bet-BB", {"call": "call"}),
}


def export(path, out_dir):
    """导出：(1) 桌上图表格式（每手牌动作或加权格）；(2) S1/S2/S3 重解用的到达范围（求解器写法）。"""
    d = json.loads(Path(path).read_text())
    s = d["strategy"]
    out_dir = Path(out_dir)
    charts = {}
    for node, (key, amap) in APP_KEYS.items():
        cell = {}
        for h in CLASSES:
            if reach_of(s, node, h) < 0.02:
                continue                      # 到不了这个节点的手牌不写进表
            acts = {amap[a]: round(100 * p, 1) for a, p in s[node][h].items() if a in amap and p >= 0.02}
            fold = round(100 * s[node][h].get("fold", 0.0), 1)
            if not acts:
                continue
            if len(acts) == 1 and fold < 2:
                cell[h] = next(iter(acts))
            else:
                total = sum(acts.values())
                cell[h] = {"weight": round(min(100.0, total), 1), "actions": {a: round(100 * p / total, 1) for a, p in acts.items()}}
        charts[key] = cell
    ranges = reach_ranges(s)
    solver = {}
    for tid, (pot, eff, *_rest) in TREES.items():
        oop, ip = ranges[tid]
        fmt = lambda r: ", ".join(f"{c}:{w:.3f}" if w < 0.999 else c for c, w in r.items() if w >= 0.005)
        solver[tid] = {"pot_bb": pot, "eff_bb": eff, "oop_range": fmt(oop), "ip_range": fmt(ip),
                       "oop_combos": round(sum(w * NCOMB[c] for c, w in oop.items()), 1),
                       "ip_combos": round(sum(w * NCOMB[c] for c, w in ip.items()), 1)}
    (out_dir / "hu100-charts.json").write_text(json.dumps({
        "source": f"hu-preflop.py fixed point, round {d['round']}, {len(d['flops'])} flops, damping {d['damping']}",
        "sizes": {"open": OPEN, "3bet": THREE, "4bet": FOUR, "jam": JAM},
        "charts": charts}, ensure_ascii=False, indent=1))
    (out_dir / "hu100-solver-ranges.json").write_text(json.dumps({
        "source": f"hu-preflop.py fixed point, round {d['round']}", "chips_per_bb": 20, "trees": solver}, ensure_ascii=False, indent=1))
    # 云端重解 S1/S2/S3 用的剧本文件（gto-trainer 流水线 --scenario-file 格式，菜单与现库一致）
    menus = {
        "T1": ("S1H", "单加注池（单挑，不动点范围）", "SB open 2.5x, BB call", ["33%, 75%", "2.5x"], ["75%, 125%", "2.5x"], ["75%, 150%", "2.5x"]),
        "T2": ("S2H", "3-bet 池（单挑，不动点范围）", "SB open 2.5x, BB 3-bet 10bb, SB call", ["33%, 66%", "2.5x"], ["66%", "2.5x"], ["66%", "2.5x"]),
        "T3": ("S3H", "4-bet 池（单挑，不动点范围）", "SB open 2.5x, BB 3-bet 10bb, SB 4-bet 22bb, BB call", ["33%, 66%", "2.5x"], ["66%", "2.5x"], ["66%", "2.5x"]),
    }
    scen = []
    for tid, (sid, desc, line, fs, ts, rs) in menus.items():
        t = solver[tid]
        scen.append({"id": sid, "description": desc, "preflop_line": line, "pot_bb": t["pot_bb"], "eff_bb": t["eff_bb"],
                     "oop_range": t["oop_range"], "ip_range": t["ip_range"], "flop_sizes": fs, "turn_sizes": ts, "river_sizes": rs})
    (out_dir / "hu100-scenarios.json").write_text(json.dumps({
        "generated": time.strftime("%Y-%m-%d"), "source": f"hu-preflop.py fixed point, round {d['round']}, {len(d['flops'])} flops",
        "note": "S1H/S2H/S3H 用不动点法算出的单挑 100bb 翻前到达范围重解 S1/S2/S3；带权重的类别表示混合频率",
        "scenarios": scen}, ensure_ascii=False, indent=1))
    print(f"wrote {out_dir / 'hu100-charts.json'}, {out_dir / 'hu100-solver-ranges.json'} and {out_dir / 'hu100-scenarios.json'}")
    for tid, t in solver.items():
        print(f"  {tid}: OOP {t['oop_combos']} combos, IP {t['ip_combos']} combos")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(HERE / "../../docs/gto-research-data/hu-preflop"))
    ap.add_argument("--equity", default=str(HERE / "../../docs/gto-research-data/hu-preflop-equity.json"))
    ap.add_argument("--flops", type=int, default=20)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--rounds", type=int, default=2, help="求解轮数减一（round 0..N）")
    ap.add_argument("--target", type=float, default=1.0, help="每面可利用度目标（% 底池）")
    ap.add_argument("--damping", type=float, default=0.5)
    ap.add_argument("--iters", type=int, default=3000, help="翻前小博弈 CFR+ 迭代数")
    ap.add_argument("--jobs", type=int, default=1, help="并行求解数（每个约 9GB 内存）")
    ap.add_argument("--threads", type=int, default=None, help="每个求解的线程数（RAYON_NUM_THREADS）")
    ap.add_argument("--reverse", action="store_true", help="从任务表尾部往前解（第二台机器用，配合目录同步）")
    ap.add_argument("--stop", type=float, default=0.02)
    ap.add_argument("--report")
    ap.add_argument("--export", help="把某轮结果导出成图表和求解范围：round-N.json 路径")
    ap.add_argument("--inner-only", help="只用某轮已解好的翻后 EV 跑翻前均衡（调试）：round-N.json 路径")
    a = ap.parse_args()
    if a.report:
        report(a.report)
    elif a.export:
        export(a.export, Path(a.export).parent)
    elif a.inner_only:
        sdir = Path(a.inner_only)
        evs = {tid: average_evs(sorted(sdir.glob(f"*_{tid}.json"))) for tid in TREES}
        eqd = json.loads(Path(a.equity).read_text())
        eq_idx = {c: k for k, c in enumerate(eqd["classes"])}
        eq = [[eqd["equity"][eq_idx[h]][eq_idx[v]] for v in CLASSES] for h in CLASSES]
        t0 = time.time()
        prev = sdir.parent.parent / f"round-{int(sdir.name[1:]) - 1}.json"
        base = json.loads(prev.read_text())["strategy"] if prev.exists() else initial_strategy()
        equilibrium = inner_equilibrium(evs, eq, pair_weights(), reach_ranges(base), iters=a.iters)
        print(f"inner equilibrium in {time.time() - t0:.1f}s\n{summarize(equilibrium)}")
        for node, action in (("sb_open", "raise"), ("bb_vs_open", "3bet"), ("bb_vs_open", "call"), ("sb_vs_3bet", "4bet"), ("sb_vs_3bet", "call"), ("bb_vs_4bet", "jam"), ("bb_vs_4bet", "call"), ("sb_vs_jam", "call")):
            hs = [f"{h}:{equilibrium[node][h].get(action, 0):.2f}" for h in CLASSES
                  if equilibrium[node][h].get(action, 0) >= 0.2 and reach_of(equilibrium, node, h) >= 0.2]
            print(f"  [{node} {action}] {len(hs)}: {' '.join(hs)}")
    else:
        run(a)
