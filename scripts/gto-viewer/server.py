#!/usr/bin/env python3
"""GTO 速查 —— 离线策略库的网页查询工具。

给一个牌面、一条翻前线、一条动作线，返回那个决策点上的完整策略：13×13 手牌网格、
逐组合频率、双方到达范围、底池与 SPR。数据是本地的 `.gtof` 库，不联网。

为什么不复用 `src/server/gto-library/serve.py`：那份是查表 API（HMAC 鉴权 + 限流，
给 Worker 调的），速查要的是网页、网格、走线这些它没有的东西。读取层是共用的
（见 `lib_backend.py`：本机走本仓库的 sidecar + gto-trainer 的 bot.py，VPS 走
holdem-notebook 的 gtolib，后者能透明解压 `.gtof.gz`）。这个文件在 `scripts/` 下，
`npm run build:server` 不会打包它。

用法：
    npm run gto:viewer                              # 本机，只绑 127.0.0.1
    npm run gto:viewer -- --lan                     # 同一个 Wi-Fi 下手机也能开
    python3 server.py --lib /opt/gto-library/v1all \
        --gtolib /opt/gto-library-v2/app --port 5313    # VPS（见 deploy/ 说明）
"""

import argparse
import ipaddress
import json
import math
import os
import random
import re
import sqlite3
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE))

import handeval                      # noqa: E402
from billing import Billing, SessionError  # noqa: E402  （Apple 的库只在开了付费时才导入）
from ai_proxy import AIError, AIProxy, MAX_BODY as AI_MAX_BODY  # noqa: E402
from ai_archive import Archive  # noqa: E402  （pymysql 只在配了 GTO_MYSQL_* 时才导入）
from lib_backend import make_backend  # noqa: E402  （路径插入之后才能导入）

RANKS = "23456789TJQKA"
SUITS = "cdhs"
_AMOUNT = re.compile(r"\((\d+)\)")

# 剧本 → 页面上的三个可选维度（桌型 / 底池类型 / 范围来源）+ 角色。
# 库里的 meta 只有 scenario_desc，翻前线要能"选"出来就得有这一层。
# variant = 同一个翻前动作下、这条线跟别的线差在哪（页面上挂在 SPR 按钮下面当副标题）。
SCENARIO_INFO = {
    "S1H":  dict(table="hu",   pot="srp",  ranges="solved", variant="单挑",
                 oop="BB（跟注方）", ip="SB（开池方）"),
    "S2H":  dict(table="hu",   pot="3bet", ranges="solved", variant="单挑",
                 oop="BB（3-bet 方）", ip="SB（跟 3-bet）"),
    "S3H":  dict(table="hu",   pot="4bet", ranges="solved", variant="单挑",
                 oop="BB（跟 4-bet）", ip="SB（4-bet 方）"),
    "S1":   dict(table="hu",   pot="srp",  ranges="chart", variant="单挑 · 旧图表范围",
                 oop="BB（跟注方）", ip="SB（开池方）"),
    "S2":   dict(table="hu",   pot="3bet", ranges="chart", variant="单挑 · 旧图表范围",
                 oop="BB（3-bet 方）", ip="SB（跟 3-bet）"),
    "S3":   dict(table="hu",   pot="4bet", ranges="chart", variant="单挑 · 旧图表范围",
                 oop="BB（跟 4-bet）", ip="SB（4-bet 方）"),
    "S1P":  dict(table="6max", pot="srp",  ranges="chart6", variant="六人 · 盲对盲，开池方无位置",
                 oop="SB（开池方）", ip="BB（跟注方）"),
    "S2P":  dict(table="6max", pot="3bet", ranges="chart6", variant="六人 · 3-bet 方有位置",
                 oop="CO（跟 3-bet）", ip="BTN（3-bet 方）"),
    "S2CC": dict(table="6max", pot="3bet", ranges="chart6", variant="六人 · 冷跟 3-bet",
                 oop="SB（3-bet 方）", ip="BB（冷跟 3-bet）"),
}

RANGE_SOURCE = {
    "solved": "自算单挑范围（不动点法）",
    "chart":  "旧图表范围（六人桌口径借用，标 approx）",
    "chart6": "六人桌图表范围（vendored GreenCharts）",
}

# 库目录里没有这套树时，SPR 那一行还是要把它列出来（灰的）——
# 数字取自解树时的配置，不能靠读文件拿到。
SCENARIO_FALLBACK = {
    "S1H": dict(spr=19.5, desc="单加注池（单挑，不动点范围）"),
    "S2H": dict(spr=4.5, desc="3-bet 池（单挑，不动点范围）"),
    "S3H": dict(spr=1.77, desc="4-bet 池（单挑，不动点范围）"),
    "S1":  dict(spr=19.5, desc="单加注池（旧图表范围）"),
    "S2":  dict(spr=4.5, desc="3-bet 池（旧图表范围）"),
    "S3":  dict(spr=1.77, desc="4-bet 池（旧图表范围）"),
    "S1P": dict(spr=16.17, desc="单加注池，开池方无位置（六人桌）"),
    "S2P": dict(spr=5.26, desc="3-bet 池，3-bet 方有位置（六人桌）"),
    "S2CC": dict(spr=4.0, desc="3-bet 池，OOP 3-bet、IP 冷跟（六人桌）"),
}

# 没解的线：页面上要显示成"选不了"并说清原因，而不是假装不存在。
# pot 对应翻前动作那一行，spr 有值的挂在 SPR 那一行。
UNSOLVED = [
    dict(id="S4", pot="limp", spr=None, desc="跛入池（SB 跛入，BB 过牌）", variant="单挑",
         why="参考图表没有 limp 范围，种子范围没跑收敛，这套树没解。"),
    dict(id="S3P", pot="4bet", spr=1.71, desc="4-bet 池，4-bet 方无位置", variant="六人",
         why="范围没定义（占不支持翻前线的 1%），没解。"),
    dict(id="S1P-ip", pot="srp", spr=19.4, desc="单加注池，开池方有位置（BTN 开池，BB 跟）",
         variant="六人", why="没有专门解；角色同构，游戏里按 S1/S1H 借用并标 approx，这里不给借用值。"),
]


def card_str(idx):
    """牌索引 → 'Ts'。编码与 postflop-solver 一致：rank*4 + suit。"""
    return RANKS[idx // 4] + SUITS[idx % 4]


def parse_cards(text):
    """'Ah 7h2c' → ['Ah','7h','2c']；写法随意，大小写不限。"""
    raw = re.findall(r"([2-9TJQKAtjqka])\s*([cdhsCDHS])", text or "")
    return [r.upper() + s.lower() for r, s in raw]


def inverse_perm(perm):
    inv = [0] * 4
    for original, mapped in enumerate(perm):
        inv[mapped] = original
    return inv


def amount_of(label):
    m = _AMOUNT.search(label)
    return int(m.group(1)) if m else None


def action_kind(label):
    for prefix, kind in (("Check", "check"), ("Fold", "fold"), ("Call", "call"),
                         ("AllIn", "allin"), ("All-in", "allin"), ("Raise", "raise")):
        if label.startswith(prefix):
            return kind
    return "bet"


# --------------------------------------------------------------------------
# 习题：/api/drill
# --------------------------------------------------------------------------
# 题库是离线生成的一份 sqlite（gto-trainer/pipeline/scripts/build_drill_bank.py），放在本文件旁边。
# 取题不读策略库、不碰树缓存，所以不进 Viewer 的那把锁。

DRILL_BANK = Path(os.environ.get("GTO_DRILL_BANK", HERE / "drill-bank.sqlite"))
DRILL_MAX = 60


def permute_suits(item, rng):
    """题库里存的是规范牌面，花色总是从梅花排起，连着做几道一眼就看得出来。
    发题时随机换一遍花色：牌面、转牌、手牌用同一个置换，策略不变（花色同构）。"""
    order = list(SUITS)
    rng.shuffle(order)
    table = dict(zip(SUITS, order))

    def cards(text):
        return "".join(text[i] + table[text[i + 1]] for i in range(0, len(text), 2))

    out = dict(item)
    for key in ("flop", "board", "hero_hand"):
        out[key] = cards(item[key])
    out["history"] = [{"card": cards(s["card"])} if "card" in s else s for s in item["history"]]
    return out


def drill_items(kp, tiers, n, exclude, rng=random):
    """按知识点 + 难度层取 n 道题。没做过的优先；不够就拿做过的补上并标 `seen`。"""
    if not DRILL_BANK.exists():
        raise ValueError("服务器上还没有题库文件（drill-bank.sqlite）")
    tiers = [str(t) for t in (tiers or [])][:8]
    if not kp or not tiers:
        raise ValueError("要给 kp 和 tiers")
    n = max(1, min(int(n or 20), DRILL_MAX))
    exclude = set(exclude or [])
    db = sqlite3.connect(f"file:{DRILL_BANK}?mode=ro", uri=True)
    try:
        marks = ",".join("?" * len(tiers))
        rows = db.execute(f"SELECT id, body FROM items WHERE kp = ? AND tier IN ({marks})",
                          [kp, *tiers]).fetchall()
        meta = dict(db.execute("SELECT key, value FROM meta").fetchall())
    finally:
        db.close()
    rng.shuffle(rows)
    fresh = [r for r in rows if r[0] not in exclude]
    stale = [r for r in rows if r[0] in exclude]
    out = []
    for item_id, body in (fresh + stale)[:n]:
        item = permute_suits(json.loads(body), rng)
        if item_id in exclude:
            item["seen"] = True
        out.append(item)
    return {"ok": True, "kp": kp, "items": out, "available": len(rows),
            "bank_version": meta.get("version")}


class Viewer:
    """一个策略库 + 一把锁。树缓存不是线程安全的，查询串行化。"""

    def __init__(self, lib_dir, cache_size, gtolib_app=None, pipeline_scripts=None):
        self.lib_dir = Path(lib_dir)
        self.B = make_backend(lib_dir, cache_size, gtolib_app, pipeline_scripts,
                              tuple(SCENARIO_INFO))
        self.lock = threading.Lock()
        self._meta = {}
        self._roots = {}        # (面, 剧本) → 解好的 .json 根节点（EV + 翻前权重）
        self._roots_max = max(4, cache_size)

    # ---- 剧本清单 ----

    def scenarios(self):
        """扫库目录得到实际存在的剧本，元数据从**小的 .json** 读，不加载整棵树。"""
        found = {}
        for p in self.lib_dir.glob("*.gtof*"):     # VPS 上是 .gtof.gz
            stem = p.name.split(".gtof")[0]
            if "_" not in stem:
                continue
            face, scen = stem.rsplit("_", 1)
            found.setdefault(scen, [0, face])
            found[scen][0] += 1
            if face < found[scen][1]:
                found[scen][1] = face
        out = []
        for scen, (count, sample) in sorted(found.items()):
            meta = self._scenario_meta(scen, sample)
            if meta is None:
                continue
            pot, eff = meta["starting_pot_bb"], meta["effective_stack_bb"]
            info = SCENARIO_INFO.get(scen, {})
            out.append({
                "id": scen,
                "faces": count,
                "desc": meta.get("scenario_desc", scen),
                "preflop_line": meta.get("preflop_line", ""),
                "pot_bb": pot,
                "eff_bb": eff,
                "spr": round(eff / pot, 2) if pot else None,
                "chips_per_bb": meta.get("chips_per_bb", 20),
                "bet_sizes": meta.get("bet_sizes", {}),
                "oop_role": info.get("oop", "OOP"),
                "ip_role": info.get("ip", "IP"),
                "table": info.get("table"),
                "pot_type": info.get("pot"),
                "ranges": info.get("ranges"),
                "variant": info.get("variant", ""),
                "range_source": RANGE_SOURCE.get(info.get("ranges"), ""),
            })
        order = {"S1H": 0, "S2H": 1, "S3H": 2, "S1P": 3, "S2P": 4, "S2CC": 5,
                 "S1": 6, "S2": 7, "S3": 8}
        out.sort(key=lambda s: (order.get(s["id"], 99), s["id"]))
        return out

    def not_here(self):
        """解过、但这个库目录里没有的剧本 —— 线上只传了六条，别让它们凭空消失。"""
        here = {s["id"] for s in self.scenarios()}
        rows = []
        for scen, info in SCENARIO_INFO.items():
            if scen in here:
                continue
            meta = SCENARIO_FALLBACK.get(scen, {})
            rows.append(dict(id=scen, pot=info["pot"], spr=meta.get("spr"),
                             variant=info["variant"], desc=meta.get("desc", scen),
                             why="这套树解过（在本机的 U 盘上），只是没上传到这台机器。"))
        return rows

    def _scenario_meta(self, scen, sample_face):
        if scen in self._meta:
            return self._meta[scen]
        # 元数据取自 .json（约 90KB，读一次缓存住），不加载几十 MB 的整棵树。
        path = self.lib_dir / f"{sample_face}_{scen}.json"
        if not path.exists():
            return None
        meta = json.loads(path.read_text())["meta"]
        self._meta[scen] = meta
        return meta

    # ---- 根节点边车：翻前权重 + 逐手 EV ----

    def root_data(self, canon, scenario):
        """`.json` 的根节点，读一次缓存住。

        树里只有量化策略；EV 和**翻前到达权重**都只在这个边车里。90KB 的文件，
        但一次网格查询要按组合查几百次，每次重新解析 JSON 是不行的，所以连同
        「组合 → 下标」的表一起缓存。
        """
        key = (canon, scenario)
        if key in self._roots:
            return self._roots[key]
        path = self.lib_dir / f"{canon}_{scenario}.json"
        root = None
        if path.exists():
            doc = json.loads(path.read_text())
            root = doc["root"]
            root["_checks"] = doc.get("checks", {})
            root["_idx"] = idx = [{}, {}]
            for side, field in ((0, "combos"), (1, "ip_combos")):
                for i, c in enumerate(root.get(field, [])):
                    idx[side][c] = i
                    idx[side][c[2:] + c[:2]] = i     # 两种写法都收
        if len(self._roots) >= self._roots_max:
            self._roots.pop(next(iter(self._roots)))
        self._roots[key] = root
        return root

    def start_weights(self, tree, canon, scenario):
        """翻前到达权重：求解器存的 `normalized_weights`，按各自的最大值归一。

        为什么必须用它：ReachTracker 是从 1.0 乘下来的，等于把「BB 里 48% 跟注的
        Q9s」和「100% 跟注的 QTs」当成一样多，范围占比和加权平均都会偏。实测
        S1H 的 Q9s/QTs = 0.484，和图表里的 48.3% 对得上。

        这些权重带了约 1% 的挡牌修正（求解器口径：weights × 对手不撞牌的权重和），
        用来给逐手 EV 加权是**精确**的（Σw·EV/Σw 逐位重现 .json 里的均值）。
        旧的 S1/S2/S3 没存 IP 侧的权重，那一侧只能按满权重算，接口里标出来。
        """
        root = self.root_data(canon, scenario)
        scale, known = [[1.0] * 1326, [1.0] * 1326], [False, False]
        if not root:
            return scale, known
        for side, field in ((0, "normalized_weights"), (1, "ip_normalized_weights")):
            raw = root.get(field)
            combos = root.get("combos" if side == 0 else "ip_combos")
            if not raw or not combos:
                continue
            top = max(raw) or 1.0
            for combo, w in zip(combos, raw):
                scale[side][self.B.combo_slot(combo)] = w / top
            known[side] = True
        return scale, known

    def reach(self, tree, canon, scenario, history):
        """到达权重 = 翻前权重 × 这条线上自己的动作频率。"""
        weights, known = self.start_weights(tree, canon, scenario)
        reach, node = self.B.reach(tree, history)
        for side in (0, 1):
            w = weights[side]
            reach[side] = [r * w[i] for i, r in enumerate(reach[side])]
        return reach, node, known

    # ---- 走线 ----

    def load(self, flop, scenario):
        canon, perm = self.B.canon_with_perm(flop)
        tree = self.B.load_tree(canon, scenario)
        if tree is None:
            raise ValueError(f"库里没有 {flop}（规范形 {canon}）的 {scenario} 解")
        # bot.Library 在面缺失时会回退到聚类代表面。速查要么给这个面的解，要么报错：
        # 拿代表面的策略当成这个面的，是这套东西最容易踩、又完全不报错的一类错。
        if tree.meta.get("flop") != canon:
            raise ValueError(f"库里只有代表面 {tree.meta.get('flop')}，没有 {flop}"
                             f"（规范形 {canon}）—— 换个库目录或换个面")
        return tree, canon, perm

    def canon_history(self, steps, perm):
        """页面传来的动作线（真实花色）→ 规范空间。"""
        out = []
        for step in steps or []:
            if isinstance(step, dict):
                out.append(self.B.apply_perm_card(step["card"], perm) if "card" in step
                           else step["action"])
            else:
                out.append(step)
        return out

    def walk_money(self, tree, history):
        """沿动作线算底池与投入。

        尺寸语义是「本街打到 N 筹码」（Bet(33) 在 100 筹码底池上就是 33% 池），
        所以 Call 是把自己本街的投入补齐到对手那一档，发牌把本街投入卷进底池。
        """
        meta = tree.meta
        cpb = meta["chips_per_bb"]
        base = round(meta["starting_pot_bb"] * cpb)
        eff = round(meta["effective_stack_bb"] * cpb)
        street, invested = [0, 0], [0, 0]
        trans = []          # 每个动作实际落到了树里的哪一档（用户可以输菜单外的尺寸）
        node = 0
        for step in history:
            kind = tree.kind(node)
            if kind == self.B.KIND_CHANCE:
                base += street[0] + street[1]
                invested = [invested[0] + street[0], invested[1] + street[1]]
                street = [0, 0]
                card = RANKS.index(step[0].upper()) * 4 + SUITS.index(step[1].lower())
                nxt = [c for lab, c in tree.children(node) if lab == card]
                if not nxt:
                    raise ValueError(f"这个节点发不出 {step}")
                node = nxt[0]
                continue
            if kind != self.B.KIND_PLAYER:
                raise ValueError("已经是终局，动作线还没走完")
            actions = tree.actions(node)
            idx, exact = self.B.translate(step, actions)
            if idx is None:
                raise ValueError(f"这个节点没有动作 {step}")
            label, player = actions[idx], tree.player(node)
            pot_before = base + street[0] + street[1]
            trans.append({
                "input": step, "mapped": label, "exact": bool(exact),
                "mapped_kind": action_kind(label),
                "mapped_bb": round(amount_of(label) / cpb, 2) if amount_of(label) else None,
                # 菜单外的尺寸按伪调和映射（对数尺度最近档），要让用户看见差多少
                "mapped_pct": round((amount_of(label) - street[player]) / pot_before * 100)
                              if amount_of(label) and pot_before else None,
                "input_pct": round((amount_of(step) - street[player]) / pot_before * 100)
                             if amount_of(step) and pot_before else None,
            })
            kind_a = action_kind(label)
            if kind_a == "call":
                street[player] = max(street)
            elif kind_a in ("bet", "raise", "allin"):
                street[player] = amount_of(label) or street[player]
            node = tree.children(node)[idx][1]
        return {
            "node": node,
            "chips_per_bb": cpb,
            "base": base,
            "street": street,
            "invested": invested,
            "eff_chips": eff,
            "pot_chips": base + street[0] + street[1],
            "trans": trans,
        }

    def node_view(self, flop, scenario, steps):
        tree, canon, perm = self.load(flop, scenario)
        history = self.canon_history(steps, perm)
        money = self.walk_money(tree, history)
        reach, node, w_known = self.reach(tree, canon, scenario, history)
        assert node == money["node"], "两次走线结果不一致"

        cpb = money["chips_per_bb"]
        pot = money["pot_chips"]
        to_bb = lambda chips: round(chips / cpb, 2)
        meta = tree.meta
        info = SCENARIO_INFO.get(scenario, {})
        oop_role, ip_role = info.get("oop", "OOP"), info.get("ip", "IP")

        counts = []
        for side in (0, 1):
            live = [w for w in reach[side] if w > 0]
            counts.append({
                "combos": len(live),
                "weight": round(sum(live), 3),
                "start_combos": len(tree.combos[side]),
            })

        out = {
            "ok": True,
            "scenario": scenario,
            "scenario_desc": meta.get("scenario_desc", scenario),
            "preflop_line": meta.get("preflop_line", ""),
            "menu": meta.get("bet_sizes", {}),
            "eff_bb": meta.get("effective_stack_bb"),
            "translated": money["trans"],
            "flop": "".join(parse_cards(flop)),
            "canon_flop": canon,
            "node": node,
            "pot_bb": to_bb(pot),
            "pot_chips": pot,
            "reach": {"oop": counts[0], "ip": counts[1]},
            # 哪一侧用上了求解器存的翻前权重（旧的 S1/S2/S3 没存 IP 侧的）
            "weights": {"oop": w_known[0], "ip": w_known[1]},
            "roles": {"oop": oop_role, "ip": ip_role},
            "history": steps or [],
        }

        kind = tree.kind(node)
        if kind == self.B.KIND_CHANCE:
            inv = inverse_perm(perm)
            cards = [{"real": self.B.apply_perm_card(self.B.card_text(lab), inv),
                      "canon": self.B.card_text(lab)}
                     for lab, _ in tree.children(node)]
            cards.sort(key=lambda c: (-RANKS.index(c["real"][0]), c["real"][1]))
            out.update({"kind": "chance", "cards": cards})
            return out

        if kind == self.B.KIND_TERMINAL:
            last = (steps or [{}])[-1]
            last_action = last.get("action", "") if isinstance(last, dict) else last
            out.update({
                "kind": "terminal",
                "reason": "fold" if str(last_action).startswith("Fold") else "showdown",
            })
            return out

        player = tree.player(node)
        actions = tree.actions(node)
        stack_left = money["eff_chips"] - money["invested"][player] - money["street"][player]
        to_call = max(money["street"]) - money["street"][player]

        # 逐手 EV 只有翻牌根节点有（求解解到河牌，导出只存了到转牌的策略）。
        ev_src = self.ev_table(tree, canon, scenario, player) if not history else None
        ev_src = ev_src if ev_src and "per_action" in ev_src else None

        cells, agg, total_w = {}, [0.0] * len(actions), 0.0
        for combo in tree.combos[player]:
            slot = self.B.combo_slot(combo)
            w = reach[player][slot]
            if w <= 0:
                continue
            freqs = tree.freqs(node, combo)
            if not freqs:
                continue
            cell = cells.setdefault(self.B.hand_class(combo),
                                    {"combos": 0, "weight": 0.0, "freqs": [0.0] * len(actions),
                                     "ev": [0.0] * len(actions), "ev_node": 0.0, "ev_w": 0.0})
            cell["combos"] += 1
            cell["weight"] += w
            total_w += w
            for i, f in enumerate(freqs):
                cell["freqs"][i] += w * f
                agg[i] += w * f
            if ev_src:
                j = ev_src["idx"].get(combo)
                if j is not None:
                    cell["ev_w"] += w
                    for i, col in enumerate(ev_src["per_action"]):
                        cell["ev"][i] += w * col[j]
                    cell["ev_node"] += w * sum(ev_src["strategy"][a][j] * ev_src["per_action"][a][j]
                                               for a in range(len(ev_src["per_action"])))

        # 对手那一侧：这个节点上他没有策略（不是他行动），但**到达范围**是有的 ——
        # 「他现在还能拿着什么」跟「我该怎么打」一样是预计算好的信息。
        opp, opp_cells, opp_w = 1 - player, {}, 0.0
        opp_ev = self.ev_table(tree, canon, scenario, opp) if not history else None
        opp_ev = opp_ev if opp_ev and "total" in opp_ev else None
        for combo in tree.combos[opp]:
            w = reach[opp][self.B.combo_slot(combo)]
            if w <= 0:
                continue
            cell = opp_cells.setdefault(self.B.hand_class(combo),
                                        {"combos": 0, "weight": 0.0, "ev": 0.0, "ev_w": 0.0})
            cell["combos"] += 1
            cell["weight"] += w
            opp_w += w
            if opp_ev:
                j = opp_ev["idx"].get(combo)
                if j is not None:
                    cell["ev_w"] += w
                    cell["ev"] += w * opp_ev["total"][j]

        out.update({
            "kind": "player",
            "player": "OOP" if player == 0 else "IP",
            "player_role": oop_role if player == 0 else ip_role,
            "to_call_bb": to_bb(to_call),
            "stack_bb": to_bb(stack_left),
            "spr": round(stack_left / pot, 2) if pot else None,
            "actions": [{
                "label": a,
                "kind": action_kind(a),
                "chips": amount_of(a),
                "bb": to_bb(amount_of(a)) if amount_of(a) else None,
                # 「打到 N」相对于**下注前**底池的占比，这是牌手熟悉的口径。
                "pct_pot": round((amount_of(a) - money["street"][player]) / pot * 100)
                           if amount_of(a) else None,
                # 加注还要给「几倍对手下注」—— 菜单本来就是按 2.5x 定的。
                "x_bet": round(amount_of(a) / max(money["street"]), 2)
                         if amount_of(a) and max(money["street"]) > 0 else None,
            } for a in actions],
            "agg": [round(x / total_w, 6) if total_w else 0.0 for x in agg],
            "cells": [{
                "hand": hand,
                "combos": c["combos"],
                "weight": round(c["weight"], 6),
                "share": round(c["weight"] / total_w, 6) if total_w else 0.0,
                "freqs": [round(f / c["weight"], 6) for f in c["freqs"]],
                **({"ev": [round(e / c["ev_w"], 4) for e in c["ev"]],
                    "ev_node": round(c["ev_node"] / c["ev_w"], 4)} if c["ev_w"] else {}),
            } for hand, c in sorted(cells.items())],
            "opp": "IP" if opp == 1 else "OOP",
            "opp_role": ip_role if opp == 1 else oop_role,
            "opp_cells": [{
                "hand": hand,
                "combos": c["combos"],
                "weight": round(c["weight"], 6),
                "share": round(c["weight"] / opp_w, 6) if opp_w else 0.0,
                **({"ev_node": round(c["ev"] / c["ev_w"], 4)} if c["ev_w"] else {}),
            } for hand, c in sorted(opp_cells.items())],
            # EV 那一档能不能点：只有翻牌根节点有，且这条线存了那一侧的 EV
            "ev": {"mine": bool(ev_src), "opp": bool(opp_ev),
                   **({"avg": {k: round(v, 3) for k, v in
                        ((self.root_data(canon, scenario) or {}).get("_checks") or {}).items()
                        if k in ("oop_avg_ev_bb", "ip_avg_ev_bb", "pot_bb")}}
                      if not history else {}),
                   "why": ("" if not history else
                           "只有翻牌根节点有精确 EV —— 求解解到河牌，导出只存了到转牌的策略。")},
        })
        return out

    def reach_view(self, flop, scenario, steps):
        """走到这个节点时双方的逐组合到达权重（真实花色），外加重解要的钱数。

        给 App 在手机上现算河牌用：库只存到转牌，河牌子博弈的输入就是转牌末的到达范围 +
        当时的底池与后手。花色置换在这里做完，App 那边不碰规范空间。
        """
        tree, canon, perm = self.load(flop, scenario)
        history = self.canon_history(steps, perm)
        money = self.walk_money(tree, history)
        reach, node, w_known = self.reach(tree, canon, scenario, history)
        assert node == money["node"], "两次走线结果不一致"
        inv = inverse_perm(perm)
        cpb = money["chips_per_bb"]
        sides = []
        for side in (0, 1):
            row = {}
            for combo in tree.combos[side]:
                w = reach[side][self.B.combo_slot(combo)]
                if w > 0:
                    row[self.B.apply_perm_hand(combo, inv)] = round(w, 6)
            sides.append(row)
        meta = tree.meta
        stacks = [money["eff_chips"] - money["invested"][s] - money["street"][s] for s in (0, 1)]
        return {
            "ok": True,
            "scenario": scenario,
            "flop": "".join(parse_cards(flop)),
            "pot_bb": money["pot_chips"] / cpb,
            "stacks_bb": [c / cpb for c in stacks],
            "chips_per_bb": cpb,
            "weights": {"oop": sides[0], "ip": sides[1]},
            "weights_known": {"oop": w_known[0], "ip": w_known[1]},
            # 建树参数照抄解库时的配置，重解出来的菜单才和库里同一条线对得上
            "menu": meta.get("bet_sizes", {}),
            "raise_cap": meta.get("raise_cap"),
        }

    def hand_view(self, flop, scenario, steps, hand):
        """指定一手具体的牌：它属于哪一侧、在当前节点怎么打、翻牌根节点的逐动作 EV。"""
        tree, canon, perm = self.load(flop, scenario)
        canon_hand = self.B.apply_perm_hand(hand, perm)
        history = self.canon_history(steps, perm)
        reach, node, w_known = self.reach(tree, canon, scenario, history)
        board = set(parse_cards(flop)) | {s["card"] for s in (steps or [])
                                          if isinstance(s, dict) and "card" in s}
        if hand[:2] in board or hand[2:] in board:
            raise ValueError(f"{hand} 用到了公共牌")

        # 一手牌可能**两边都有**（比如 22 常常在双方范围里），不能只报第一个命中的。
        info = SCENARIO_INFO.get(scenario, {})
        slot = self.B.combo_slot(canon_hand)
        acting_side = (tree.player(node)
                       if tree.kind(node) == self.B.KIND_PLAYER else None)
        sides = []
        for s in (0, 1):
            if canon_hand not in tree.combo_idx[s]:
                continue
            row = {
                "side": "OOP" if s == 0 else "IP",
                "role": info.get("oop" if s == 0 else "ip", ""),
                "weight": round(reach[s][slot], 6),
                "acting": s == acting_side,
            }
            if row["acting"]:
                row["actions"] = tree.actions(node)
                row["freqs"] = [round(f, 6) for f in tree.freqs(node, canon_hand)]
            # 逐手 EV 只有翻牌根节点有（求解器写在 .json 里；树里只存策略）。
            if not history:
                row["ev"] = self._root_ev(canon, scenario, canon_hand, s)
            sides.append(row)

        if not sides:
            return {"ok": True, "hand": hand, "in_range": False,
                    "hand_class": self.B.hand_class(canon_hand),
                    "note": "这手牌不在本剧本任何一方的翻前范围里"}
        sides.sort(key=lambda r: not r["acting"])   # 行动方排前面
        return {"ok": True, "hand": hand, "in_range": True,
                "hand_class": self.B.hand_class(canon_hand), "sides": sides}

    def ev_table(self, tree, canon, scenario, side):
        """根节点：每个组合的逐动作 EV + 整手 EV（组合 → 值，规范花色）。

        整手 EV 用 `.json` 里的**浮点**策略算 Σ 策略×EV，不用树里的 u8 频率 ——
        两者只差量化噪声，但既然精确值就在手边，没理由用有损的那份。
        """
        root = self.root_data(canon, scenario)
        if not root:
            return None
        if side == 0:
            if "ev_bb" not in root:
                return None
            # EV 的列序来自 .json 的 actions，表头用的是树里的 actions。两边同一个
            # 节点、同一个求解器，理应一样；一旦不一样，每一列 EV 都会挂错动作名，
            # 而且不会有任何报错 —— 所以这里挡一道。
            if root.get("actions") != tree.actions(0):
                raise ValueError(f"{canon}_{scenario}: 边车与树的根节点动作不一致 "
                                 f"{root.get('actions')} vs {tree.actions(0)}")
            ev, st, combos = root["ev_bb"], root["strategy"], root["combos"]
            return {"actions": root["actions"], "per_action": ev, "strategy": st,
                    "combos": combos, "idx": root["_idx"][0]}
        if "ip_ev_bb" not in root:
            return None
        return {"total": root["ip_ev_bb"], "combos": root["ip_combos"],
                "idx": root["_idx"][1]}

    def _root_ev(self, canon, scenario, canon_hand, side):
        """翻牌根节点的逐手 EV。

        只有根节点有：求解是解到河牌的（所以这些 EV 是全局精确值），但导出只存了
        到转牌的**策略** —— EV 不是策略，当时没一起导出。根节点以下要 EV 只能重解。
        IP 侧根节点不行动，所以没有「各个动作」，只有整手 EV；旧的 S1/S2/S3 连这个
        也没存。
        """
        root = self.root_data(canon, scenario)
        if not root:
            return None
        idx = root["_idx"][side].get(canon_hand)
        if idx is None:
            return None
        if side == 0 and "ev_bb" in root:
            return {"per_action": [round(e[idx], 4) for e in root["ev_bb"]],
                    "actions": root["actions"], "unit": "bb"}
        if side == 1 and "ip_ev_bb" in root:
            return {"total": round(root["ip_ev_bb"][idx], 4), "unit": "bb"}
        return None

    def _group_ev(self, canon, scenario, perm, side, real_combos, actions):
        """一组组合在翻牌根节点的逐动作 EV：每个组合一行 + 均值。

        均值有用但会骗人：均衡里被混合的动作 EV 本来就该**相等**，所以三档之间只会
        差一点求解残差。页面要把这个差有多小（`spread`）一起给出来，不然读的人会
        以为「频率高 = EV 高」。真正决定选哪一档的东西在对手的应对里，不在这一列。
        """
        rows, mean = [], None
        for combo in real_combos:
            ev = self._root_ev(canon, scenario, self.B.apply_perm_hand(combo, perm), side)
            if ev:
                rows.append({"combo": combo,
                             **({"per_action": ev["per_action"]} if side == 0
                                else {"total": ev["total"]})})
        if not rows:
            return None
        if side == 0:
            n = len(rows)
            mean = [round(sum(r["per_action"][i] for r in rows) / n, 4)
                    for i in range(len(actions))]
            return {"unit": "bb", "actions": actions, "per_combo": rows, "mean": mean,
                    "spread": round(max(mean) - min(mean), 4)}
        return {"unit": "bb", "per_combo": rows,
                "mean_total": round(sum(r["total"] for r in rows) / len(rows), 4)}

    def combo_view(self, flop, scenario, steps, hand_class):
        """一个手牌类别在当前节点的逐组合明细（真实花色）。"""
        tree, canon, perm = self.load(flop, scenario)
        history = self.canon_history(steps, perm)
        reach, node, w_known = self.reach(tree, canon, scenario, history)
        if tree.kind(node) != self.B.KIND_PLAYER:
            raise ValueError("这个节点不是决策点")
        player = tree.player(node)
        actions = tree.actions(node)
        inv = inverse_perm(perm)
        ev_src = self.ev_table(tree, canon, scenario, player) if not history else None
        rows = []
        for combo in tree.combos[player]:
            if self.B.hand_class(combo) != hand_class:
                continue
            w = reach[player][self.B.combo_slot(combo)]
            freqs = tree.freqs(node, combo)
            if not freqs:
                continue
            row = {
                "combo": self.B.apply_perm_hand(combo, inv),
                "canon": combo,
                "weight": round(w, 6),
                "live": w > 0,
                "freqs": [round(f, 6) for f in freqs],
            }
            j = ev_src["idx"].get(combo) if ev_src else None
            if j is not None:
                if "per_action" in ev_src:
                    row["ev"] = [round(col[j], 4) for col in ev_src["per_action"]]
                    row["ev_node"] = round(sum(ev_src["strategy"][a][j] * ev_src["per_action"][a][j]
                                               for a in range(len(ev_src["per_action"]))), 4)
                else:
                    row["ev_node"] = round(ev_src["total"][j], 4)
            rows.append(row)
        rows.sort(key=lambda r: (-r["weight"], r["combo"]))
        return {"ok": True, "hand": hand_class, "actions": actions,
                "player": "OOP" if player == 0 else "IP", "combos": rows,
                "weights_known": w_known[player]}

    def explain(self, flop, scenario, steps, hand, side=None):
        """「为什么这么打」—— 一张只放**算得出来**的数的卡片。

        四样东西，来源各不相同，页面上要分开标：

        1. 牌型 / 听牌 —— 五张牌评出来的，确定。
        2. 在自己范围里的强度分位、此刻领先对手范围的多少 —— 用同一套评牌把双方
           范围排序，按到达权重加总，确定（对手那边扣掉跟我们撞牌的组合）。
        3. **对手面对每档尺寸怎么应对** —— 直接读子节点上对手的策略，确定。
           这是最接近「为什么选这一档」的一项：大尺寸换来多少弃牌，表里就写着。
        4. 逐动作 EV —— 求解器算的，但只有翻牌根节点有（库里只存策略）。

        故意不算的：胜率/权益。那要枚举转牌河牌，要么慢要么带蒙特卡洛噪声，
        而这张卡片的价值就在于每个数都是精确的。牌力比较是「此刻摊牌谁大」，
        不是「最终谁赢」，页面上照这个说法写。
        """
        tree, canon, perm = self.load(flop, scenario)
        history = self.canon_history(steps, perm)
        reach, node, w_known = self.reach(tree, canon, scenario, history)
        if tree.kind(node) != self.B.KIND_PLAYER:
            raise ValueError("这个节点不是决策点")
        actor = tree.player(node)
        me = actor if not side else (0 if side.upper() == "OOP" else 1)
        opp, inv = 1 - me, inverse_perm(perm)
        actions = tree.actions(node)
        info = SCENARIO_INFO.get(scenario, {})

        # 花色置换不改变牌力大小，所以整段都在规范空间里算，只在输出时换回真实花色。
        board = parse_cards(tree.meta["flop"]) + [
            self.B.apply_perm_card(s["card"], perm)
            for s in (steps or []) if isinstance(s, dict) and "card" in s]

        def live(seat):
            out = []
            for combo in tree.combos[seat]:
                w = reach[seat][self.B.combo_slot(combo)]
                if w > 0:
                    out.append((combo, w, handeval.strength((combo[:2], combo[2:]), board)))
            return out

        mine, theirs = live(me), live(opp)
        want = "".join(parse_cards(hand)) if len(parse_cards(hand)) == 2 else hand.strip()
        if len(want) == 4:
            slot = self.B.combo_slot(self.B.apply_perm_hand(want, perm))
            targets = [t for t in mine if self.B.combo_slot(t[0]) == slot]
        else:
            targets = [t for t in mine if self.B.hand_class(t[0]) == want]
        if not targets:
            return {"ok": True, "hand": want, "found": False,
                    "note": "这手牌在这个节点上没有到达权重（不在范围里，或者被公共牌吃掉了）"}

        mine_w = sum(w for _, w, _ in mine)
        theirs_w = sum(w for _, w, _ in theirs)

        def versus(combo, my_s):
            """此刻摊牌：领先 / 打平 / 落后对手范围的多少（扣掉跟我们撞牌的组合）。"""
            dead = {combo[:2], combo[2:]}
            ahead = tie = behind = live_w = 0.0
            for c, w, s in theirs:
                if c[:2] in dead or c[2:] in dead:
                    continue
                live_w += w
                if s > my_s:
                    behind += w
                elif s == my_s:
                    tie += w
                else:
                    ahead += w
            n = live_w or 1.0
            return {"ahead": ahead / n, "tie": tie / n, "behind": behind / n}

        # 同一个手牌类型里，花色不同打法常常不同（后门同花那两个组合下注更多），
        # 所以按「牌型 + 听牌」分组，别把差异平均掉。
        groups = {}
        for combo, w, s in targets:
            made = handeval.describe((combo[:2], combo[2:]), board)
            key = (made["category"], made["detail"], tuple(made["draws"]))
            g = groups.setdefault(key, {"made": made, "combos": [], "weight": 0.0,
                                        "freqs": [0.0] * len(actions), "rank": 0.0,
                                        "vs": {"ahead": 0.0, "tie": 0.0, "behind": 0.0}})
            g["combos"].append(self.B.apply_perm_hand(combo, inv))
            g["weight"] += w
            if me == actor:
                for i, f in enumerate(tree.freqs(node, combo) or []):
                    g["freqs"][i] += w * f
            g["rank"] += w * sum(ww for _, ww, ss in mine if ss < s)
            v = versus(combo, s)
            for k in g["vs"]:
                g["vs"][k] += w * v[k]

        # 对手对每档尺寸的应对：他在子节点上的策略，按他自己的到达权重加总。
        # 他的到达权重不会因为我们这一手动作而变（只有他自己的动作和发牌才会改），
        # 所以不用重走一遍线；撞牌是按我们这手牌扣的，扣完再归一。
        responses = []
        for i, label in enumerate(actions if me == actor else []):
            child = tree.children(node)[i][1]
            kind = tree.kind(child)
            if kind == self.B.KIND_TERMINAL:
                responses.append({"label": label, "note": "这一步就结束了"})
                continue
            if kind == self.B.KIND_CHANCE:
                responses.append({"label": label, "note": "轮不到他动作，直接发牌"})
                continue
            if tree.player(child) != opp:
                responses.append({"label": label, "note": "子节点还是自己行动"})
                continue
            opp_acts = tree.actions(child)
            # kinds 要把**频率为 0 的**也带上：「大注他一次都不加」正是要看的东西，
            # 从表里消失就等于没说。
            kinds = list(dict.fromkeys(action_kind(a) for a in opp_acts))
            kind_of = [action_kind(a) for a in opp_acts]

            # 先把整条范围加总一次，再**按每个目标组合**减掉跟它撞牌的部分。
            # 撞牌必须一个组合一个组合地扣：查「99」时把四张 9 一起扣掉是错的 ——
            # 我们手上只有两张，剩下两张他照样能拿。
            rows, tot_all, sum_all = [], 0.0, dict.fromkeys(kinds, 0.0)
            for combo, w, _ in theirs:
                freqs = tree.freqs(child, combo)
                if not freqs:
                    continue
                rows.append((combo, w, freqs))
                tot_all += w
                for j, f in enumerate(freqs):
                    sum_all[kind_of[j]] += w * f

            acc, acc_w = dict.fromkeys(kinds, 0.0), 0.0
            for combo, wt, _ in targets:
                dead = {combo[:2], combo[2:]}
                tot, sub = tot_all, dict(sum_all)
                for c, w, freqs in rows:
                    if c[:2] in dead or c[2:] in dead:
                        tot -= w
                        for j, f in enumerate(freqs):
                            sub[kind_of[j]] -= w * f
                if tot <= 0:
                    continue
                acc_w += wt
                for k in kinds:
                    acc[k] += wt * sub[k] / tot
            responses.append({
                "label": label, "actions": opp_acts, "kinds": kinds,
                "dist": {k: round(v / acc_w, 6) for k, v in acc.items()} if acc_w else {},
            })

        out = []
        for g in sorted(groups.values(), key=lambda g: -g["weight"]):
            w = g["weight"]
            row = {
                "combos": sorted(g["combos"]), "weight": round(w, 4),
                "share": round(w / mine_w, 6) if mine_w else 0.0,
                "made": g["made"],
                # 「比自己范围里 X 的权重强」—— 分位，不是胜率
                "rank": round(g["rank"] / w / mine_w, 4) if mine_w else None,
                "vs_opp": {k: round(v / w, 4) for k, v in g["vs"].items()},
                "freqs": [round(f / w, 6) for f in g["freqs"]] if me == actor else None,
            }
            if not history:     # 逐手 EV 只有翻牌根节点有
                row["ev"] = self._group_ev(canon, scenario, perm, me, g["combos"], actions)
            out.append(row)

        return {
            "ok": True, "found": True, "hand": want,
            "side": "OOP" if me == 0 else "IP",
            "role": info.get("oop" if me == 0 else "ip", ""),
            "acting": me == actor,
            "opp_role": info.get("ip" if me == 0 else "oop", ""),
            "board": [self.B.apply_perm_card(c, inv) for c in board],
            "actions": [{"label": a, "kind": action_kind(a)} for a in actions],
            "range": {"mine_combos": len(mine), "mine_weight": round(mine_w, 3),
                      "opp_combos": len(theirs), "opp_weight": round(theirs_w, 3)},
            "weights": {"mine": w_known[me], "opp": w_known[opp]},
            "groups": out,
            "responses": responses,
        }


# --------------------------------------------------------------------------
# 按 IP 限流
# --------------------------------------------------------------------------
# App 的账号密码是打进安装包的，拆包就能拿到，所以挡批量抓库、防这台 3.8 GB 的
# 小机器被压垮，靠的是这一层：每个客户端 IP 一个令牌桶。Caddy 的 rate_limit 是
# 第三方插件，线上那份 Caddy 没编进去，所以做在应用里。

class IpRateLimiter:
    """每个客户端 IP 一个令牌桶，整张表一把锁（ThreadingHTTPServer 会并发进来）。

    表不能无限长：闲到桶已经回满（`burst / rate` 秒没来）的条目跟一个新 IP 没有
    区别，定期删掉。再加一道条目数硬上限兜底 —— 真被大量不同 IP 打的时候，
    先扔最久没来的（被扔掉的下次来按满桶算，只是放宽，不会误伤）。
    """

    SWEEP_EVERY = 60        # 秒

    def __init__(self, rate, burst, max_ips=10000):
        self.rate, self.burst, self.max_ips = rate, burst, max_ips
        self.buckets = {}   # ip → [剩余令牌, 上次更新时刻, 这一轮超限是否已打过日志]
        self.lock = threading.Lock()
        self.swept = time.monotonic()

    def take(self, ip):
        """拿一个令牌。拿到返回 (0, False)；拿不到返回 (要等几秒, 是否这一轮第一次超限)。"""
        with self.lock:
            now = time.monotonic()
            if now - self.swept > self.SWEEP_EVERY or len(self.buckets) >= self.max_ips:
                self._sweep(now)
            b = self.buckets.get(ip)
            if b is None:
                b = self.buckets[ip] = [self.burst, now, False]
            else:
                b[0] = min(self.burst, b[0] + (now - b[1]) * self.rate)
                b[1] = now
            if b[0] >= 1:
                b[0] -= 1
                b[2] = False
                return 0, False
            first, b[2] = not b[2], True
            return (1 - b[0]) / self.rate, first

    def _sweep(self, now):
        idle = self.burst / self.rate
        self.buckets = {ip: b for ip, b in self.buckets.items() if now - b[1] < idle}
        if len(self.buckets) >= self.max_ips * 3 // 4:
            recent = sorted(self.buckets.items(), key=lambda kv: kv[1][1])
            self.buckets = dict(recent[-(self.max_ips // 2):])
        self.swept = now


def ip_key(ip):
    """限流按什么算「同一个客户端」：IPv4 按单个地址；IPv6 按 /64 ——
    一台设备通常就拿到一整个 /64，按单个地址算的话换个后缀就是新桶。"""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip[:64]
    if addr.version == 6:
        return str(ipaddress.ip_network(f"{addr}/64", strict=False))
    return str(addr)


# --------------------------------------------------------------------------
# 付费关卡（billing.py；gto-trainer apple/GtoLookup/DESIGN.md §9.4）
# --------------------------------------------------------------------------
# 翻后这几个接口按「局面」记免费额度：剧本 + 规范翻牌（换花色绕不开）。
# 同一个局面里随便走线、点手牌、算河牌（/api/reach）都不另扣。
SPOT_PATHS = frozenset({"/api/node", "/api/combos", "/api/explain", "/api/reach", "/api/hand"})
GATED_PATHS = SPOT_PATHS | {"/api/drill"}


class Denied(Exception):
    """关卡拦下：直接回这个状态码和报文。"""

    def __init__(self, status, body, headers=()):
        super().__init__(body.get("error"))
        self.status, self.body, self.headers = status, body, list(headers)


class Pass:
    """关卡放行：免费用户这次记了哪个局面（查询出错要退回），以及要带的响应头。"""

    def __init__(self, claims=None, spot=None, new=False, headers=()):
        self.claims, self.spot, self.new, self.headers = claims, spot, new, list(headers)


class Handler(BaseHTTPRequestHandler):
    viewer = None
    limiter = None
    billing = None      # None = 付费关（没设 GTO_SESSION_SECRET），谁都不查 token
    ai = None           # None = AI 问答关（没设 GTO_AI_KEY），/api/ai/chat 回 404
    server_version = "gto-viewer/1"

    def log_message(self, fmt, *args):  # 默认实现会把每个请求打到 stderr
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8", headers=()):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def client_ip(self):
        """真实客户端 IP。线上前面是 Caddy（同机 127.0.0.1 反代过来），它会用真实对端
        改写 X-Forwarded-For（不信任客户端自己带的），所以取第一个；对端不是本机时
        这个头谁都能伪造，一律不信。"""
        peer = self.client_address[0]
        if peer == "127.0.0.1":
            first = self.headers.get("X-Forwarded-For", "").split(",")[0].strip()
            if first:
                return first
        return peer

    def auth_user(self):
        """Caddy 认过的 Basic Auth 用户名（`header_up X-Auth-User {http.auth.user.id}`，
        会覆盖客户端自己带的同名头）。和 X-Forwarded-For 一样，只在对端是本机时才信。"""
        if self.client_address[0] == "127.0.0.1":
            return self.headers.get("X-Auth-User", "").strip() or None
        return None

    def _gate(self, path, req):
        """查库之前过一道：要不要 token、是不是 Pro、免费额度够不够。拦下就抛 Denied。"""
        billing = self.billing
        if billing is None or path not in GATED_PATHS or billing.is_exempt(self.auth_user()):
            return Pass()
        claims = billing.check_token(self.headers.get("X-Gto-Session", "").strip())
        if claims is None:
            raise Denied(403, {"ok": False, "code": "session_required",
                               "error": "要先向服务器登记 App Store 账号（token 没带、过期或不对）"})
        if claims["plan"] == "pro":
            return Pass(claims)
        if path == "/api/drill":
            if not billing.learn_allowed(claims, req.get("kp")):
                raise Denied(402, {"ok": False, "code": "pro_required", "reason": "learn_level",
                                   "error": "这个单元要升级到 Pro"})
            return Pass(claims)
        spot = self._spot(req)
        if spot is None:
            # 牌面 / 剧本不成形就直接挡掉：/api/combos 这几个接口自己不查翻牌是不是三张，
            # 放过去等于给了一条不记额度的路
            raise Denied(400, {"ok": False, "error": "翻牌要三张（例如 Ah7h2c），还要给剧本"})
        allowed, new, left = billing.charge(claims, spot)
        headers = [("X-Gto-Spots-Left", str(left))]
        if not allowed:
            raise Denied(402, {"ok": False, "code": "pro_required", "reason": "daily_spots",
                               "error": f"今天的 {billing.free_spots} 个免费局面用完了"}, headers)
        return Pass(claims, spot, new, headers)

    def _spot(self, req):
        """局面的键：剧本 + 规范翻牌，和 Viewer.load 用同一个 canon_with_perm。"""
        flop = "".join(parse_cards(req.get("flop", "")))
        scenario = req.get("scenario")
        if len(flop) != 6 or not isinstance(scenario, str) or not scenario:
            return None
        try:
            canon, _ = self.viewer.B.canon_with_perm(flop)
        except Exception:
            return None
        return f"{scenario}:{canon}"

    def _session(self, req):
        """POST /api/session：Apple 签名 → token + 额度。付费关着就跟没有这个接口一样（404），
        App 见 404 就不带 token —— 这也是连旧版服务端时的走法。"""
        if self.billing is None:
            return self._send(404, {"ok": False, "error": "没有这个路径"})
        try:
            return self._send(200, self.billing.open_session(req))
        except SessionError as e:
            return self._send(e.status, {"ok": False, "error": e.message, "code": e.code})

    def _ai_caller(self):
        """AI 接口（chat / feedback / agent）的调用方：(atid, plan)。没带对 token 就回 403，返回 None。
        - 付费关着（本机开发）：都能用，记在 "local" 名下；
        - Caddy 认过的豁免账号（GTO_SESSION_EXEMPT）：算 Pro；
        - 其余要带 X-Gto-Session，按 token 里的 plan。"""
        billing, user = self.billing, self.auth_user()
        if billing is None:
            return "local", "pro"
        if billing.is_exempt(user):
            return f"exempt:{user}", "pro"
        claims = billing.check_token(self.headers.get("X-Gto-Session", "").strip())
        if claims is None:
            self._send(403, {"ok": False, "code": "session_required",
                             "error": "要先向服务器登记 App Store 账号（token 没带、过期或不对）"})
            return None
        return claims["atid"], claims["plan"]

    def _ai_call(self, fn):
        """AI 关着回 404；调用方认不出回 403；fn(atid, plan) → (响应体, 响应头)，AIError 照原样回。"""
        if self.ai is None:
            return self._send(404, {"ok": False, "error": "AI 问答没开"})
        caller = self._ai_caller()
        if caller is None:
            return
        try:
            body, headers = fn(*caller)
        except AIError as e:
            return self._send(e.status, e.body)
        except Exception:
            traceback.print_exc()
            return self._send(500, {"ok": False, "error": "AI 代理出错了"})
        return self._send(200, body, headers=headers)

    def _ai(self, req):
        """POST /api/ai/chat（ai_proxy.py；带 X-Gto-Agent 的合约见 ai_agent/2/CONTRACT.md §1）。"""
        h = self.headers
        return self._ai_call(lambda atid, plan: self.ai.chat(
            req, atid, plan, conversation=h.get("X-Gto-Conversation"), agent=h.get("X-Gto-Agent"),
            locale=h.get("X-Gto-Locale"), turn=h.get("X-Gto-Turn")))

    def _ai_feedback(self, req):
        """POST /api/ai/feedback（CONTRACT §1.6）：👍/👎，进存档，不计次数。"""
        return self._ai_call(lambda atid, plan: (self.ai.feedback(req, atid), ()))

    def _ai_agent(self, agent, query):
        """GET /api/ai/agent/<n>（CONTRACT §1.5）：调试版直连和评测取同一份提示词、工具、参数。不计次数。"""
        variant = (parse_qs(query).get("variant") or [None])[0]
        return self._ai_call(lambda atid, plan: (self.ai.agent_info(agent, atid, variant), ()))

    def _throttled(self):
        """超限就回 429，返回 True。"""
        if self.limiter is None:
            return False
        ip = ip_key(self.client_ip())
        wait, first = self.limiter.take(ip)
        if not wait:
            return False
        if first:   # 一轮超限只记一行，别让抓库的把日志也刷爆
            print(f"限流 {ip} {self.command} {self.path.split('?')[0]}", flush=True)
        self._send(429, {"ok": False, "error": "请求太频繁，请稍后再试"},
                   headers=[("Retry-After", str(math.ceil(wait)))])
        return True

    def do_GET(self):
        if self._throttled():
            return
        path, _, query = self.path.partition("?")
        if path.startswith("/api/ai/agent/"):
            return self._ai_agent(path[len("/api/ai/agent/"):], query)
        if path in ("/", "/index.html"):
            page = HERE / "index.html"
            if not page.exists():
                return self._send(500, {"ok": False, "error": "index.html 不见了"})
            return self._send(200, page.read_bytes(), "text/html; charset=utf-8")
        if path == "/api/scenarios":
            with self.viewer.lock:
                return self._send(200, {"ok": True, "lib": str(self.viewer.lib_dir),
                                        "scenarios": self.viewer.scenarios(),
                                        "unsolved": UNSOLVED + self.viewer.not_here(),
                                        "range_source": RANGE_SOURCE})
        return self._send(404, {"ok": False, "error": "没有这个路径"})

    def do_POST(self):
        path = self.path.split("?")[0]
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if path in ("/api/ai/chat", "/api/ai/feedback") and length > AI_MAX_BODY:
                # 不大就读完再回（理由同下面的 429：没读完就关，对端看到的是连接重置）；大得离谱的直接关
                if length <= 16 * AI_MAX_BODY:
                    self.rfile.read(length)
                self.close_connection = True
                if self._throttled():   # 超长的也要算进限流，不然能不限次地让服务端读 4 MB
                    return
                return self._send(413, {"ok": False, "error": "这段对话太长了，开个新对话吧"})
            body = self.rfile.read(length)
        except Exception as e:
            return self._send(400, {"ok": False, "error": f"报文不合法: {e}"})
        # 先把请求体读完再判限流：带着没读的数据关连接，内核会回 RST，
        # Caddy 那边看到的就是连接被重置（502），而不是这个 429。
        if self._throttled():
            return
        try:
            req = json.loads(body or b"{}")
        except Exception as e:
            return self._send(400, {"ok": False, "error": f"报文不合法: {e}"})

        if not isinstance(req, dict):
            return self._send(400, {"ok": False, "error": "报文要是 JSON 对象"})
        if path == "/api/session":
            return self._session(req)
        if path == "/api/ai/chat":
            return self._ai(req)
        if path == "/api/ai/feedback":
            return self._ai_feedback(req)
        try:
            gate = self._gate(path, req)
        except Denied as d:
            return self._send(d.status, d.body, headers=d.headers)
        try:
            body = self._dispatch(path, req)
        except Exception as e:
            if gate.new:
                self.billing.refund(gate.claims, gate.spot)
            traceback.print_exc()
            return self._send(400, {"ok": False, "error": f"{type(e).__name__}: {e}"})
        if body is None:
            return self._send(404, {"ok": False, "error": "没有这个路径"})
        return self._send(200, body, headers=gate.headers)

    def _dispatch(self, path, req):
        """查库。返回响应体；没有这个路径返回 None；查询出错抛异常（回 400）。"""
        if path == "/api/drill":
            return drill_items(req.get("kp"), req.get("tiers"), req.get("n"), req.get("exclude"))
        flop = "".join(parse_cards(req.get("flop", "")))
        if path == "/api/node":
            if len(flop) != 6:
                raise ValueError("翻牌要三张，例如 Ah7h2c")
            with self.viewer.lock:
                return self.viewer.node_view(flop, req["scenario"], req.get("history"))
        if path == "/api/reach":
            if len(flop) != 6:
                raise ValueError("翻牌要三张，例如 Ah7h2c")
            with self.viewer.lock:
                return self.viewer.reach_view(flop, req["scenario"], req.get("history"))
        if path == "/api/combos":
            with self.viewer.lock:
                return self.viewer.combo_view(flop, req["scenario"], req.get("history"), req["hand"])
        if path == "/api/hand":
            hand = "".join(parse_cards(req.get("hand", "")))
            if len(hand) != 4:
                raise ValueError("手牌要两张，例如 AhKd")
            with self.viewer.lock:
                return self.viewer.hand_view(flop, req["scenario"], req.get("history"), hand)
        if path == "/api/explain":
            with self.viewer.lock:
                return self.viewer.explain(flop, req["scenario"], req.get("history"), req["hand"],
                                           req.get("side"))
        return None


def lan_ip():
    """本机在局域网里的地址。

    先问 Wi-Fi / 以太网口本身：只让内核挑路由的话，开着代理时会拿到隧道网卡的
    198.18.x.x（实测），手机照着连不上。
    """
    import socket
    import subprocess
    for iface in ("en0", "en1"):
        try:
            ip = subprocess.run(["ipconfig", "getifaddr", iface],
                                capture_output=True, text=True, timeout=2).stdout.strip()
            if ip:
                return ip
        except (OSError, subprocess.SubprocessError):
            break
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.168.255.255", 1))
        ip = s.getsockname()[0]
        return ip if not ip.startswith(("198.18.", "198.19.")) else "你的局域网 IP"
    except OSError:
        return "你的局域网 IP"
    finally:
        s.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lib", default=os.environ.get("GTO_LIBRARY_DIR",
                                                    "/Volumes/mxSSD/gto-library/v1"))
    ap.add_argument("--pipeline-scripts",
                    default=os.environ.get("GTO_PIPELINE_SCRIPTS",
                                           str(Path.home() / "workspace/gto-trainer/pipeline/scripts")),
                    help="本机读取器：gto-trainer 的 pipeline/scripts（bot.py 在这）")
    ap.add_argument("--gtolib", default=os.environ.get("GTO_LIBRARY_APP"),
                    help="VPS 读取器：holdem-notebook 的 services/library 目录"
                         "（线上是 /opt/gto-library-v2/app），能透明解压 .gtof.gz")
    ap.add_argument("--cache-size", type=int, default=int(os.environ.get("GTO_TREE_CACHE", "6")))
    ap.add_argument("--host", default="127.0.0.1",
                    help="默认只绑本机。手机要连就用 --lan（等价于 0.0.0.0）")
    ap.add_argument("--lan", action="store_true",
                    help="绑 0.0.0.0，同一个 Wi-Fi 下手机可以打开；服务无鉴权，只在可信网络里用")
    ap.add_argument("--port", type=int, default=int(os.environ.get("GTO_VIEWER_PORT", "5312")))
    # 正常用法：点一下发 1～3 个请求，学习页一次 /api/drill 取一组题。每秒补 2 个、
    # 桶深 40，人连着猛点几十秒也碰不到；抓库的被压到每个 IP 每秒 2 个。
    ap.add_argument("--rate", type=float, default=float(os.environ.get("GTO_VIEWER_RATE", "2")),
                    help="限流：每个客户端 IP 每秒补充几个请求（令牌桶）。0 = 不限流")
    ap.add_argument("--burst", type=float, default=float(os.environ.get("GTO_VIEWER_BURST", "40")),
                    help="限流：桶深，即一个 IP 最多能连发多少个请求")
    # 付费（billing.py）：设了 GTO_SESSION_SECRET 才开，其余配置也在环境变量里（README）
    ap.add_argument("--usage-db", default=os.environ.get("GTO_USAGE_DB", str(HERE / "usage.sqlite")),
                    help="免费额度表（sqlite）。线上在 /var/lib/gto-viewer（unit 里的 StateDirectory）")
    ap.add_argument("--require-billing", action="store_true",
                    help="没设 GTO_SESSION_SECRET 就不启动 —— 线上带着，免得付费悄悄关掉")
    ap.add_argument("--trust-xcode-storekit", metavar="CERT",
                    help="只在本机测试用：也认 Xcode 本地 StoreKit 测试签的 JWS（证书从 Xcode 的 "
                         "Editor › Save Public Certificate 导出）。线上绝不能带")
    args = ap.parse_args()

    if not Path(args.lib).is_dir():
        print(f"✗ 找不到策略库：{args.lib}", file=sys.stderr)
        if "Volumes" in args.lib:
            print("  外置盘没挂载？插上 mxSSD 再跑，或用 --lib 指到别处。", file=sys.stderr)
        sys.exit(2)

    host = "0.0.0.0" if args.lan else args.host
    Handler.viewer = Viewer(args.lib, args.cache_size, args.gtolib, args.pipeline_scripts)
    if args.rate > 0:
        Handler.limiter = IpRateLimiter(args.rate, max(1.0, args.burst))
    Handler.billing = Billing.from_env(args.usage_db, xcode_cert=args.trust_xcode_storekit)
    if Handler.billing is None and (args.require_billing or args.trust_xcode_storekit):
        print("✗ 没设 GTO_SESSION_SECRET，付费开不了（--require-billing / --trust-xcode-storekit 要它）",
              file=sys.stderr)
        sys.exit(2)
    Handler.ai = AIProxy.from_env(args.usage_db, os.environ)
    archive_note = None
    if Handler.ai is not None:
        # 后台线程等横幅打完再起：它连上 / 连不上那行要排在「存档」行后面
        Handler.ai.archive, archive_note = Archive.from_env(os.environ, start=False)
    scen = Handler.viewer.scenarios()
    print(f"策略库 {args.lib}（读取器 {Handler.viewer.B.name}）")
    print("剧本：" + "、".join(f"{s['id']}({s['faces']})" for s in scen))
    print(f"限流   每个 IP 每秒 {args.rate:g} 个，最多连发 {args.burst:g} 个" if args.rate > 0
          else "限流   关")
    b = Handler.billing
    if b is None:
        print("付费   关（没设 GTO_SESSION_SECRET）：不查 token，/api/session 回 404")
    else:
        print(f"付费   开：认 {'、'.join(b.verifier.environments)} 的签名；免费每天 {b.free_spots} 个局面、"
              f"学习到 {b.free_kp_prefix}；豁免 {'、'.join(sorted(b.exempt)) or '无'}；额度表 {args.usage_db}")
        if "Production" not in b.verifier.environments:
            print("⚠️  没设 GTO_APP_APPLE_ID：只认沙盒，正式环境的购买换不到 token")
        if args.trust_xcode_storekit:
            print("⚠️  --trust-xcode-storekit：Xcode 本地测试签的凭证也算数，只能在本机用")
    a = Handler.ai
    if a is None:
        print("AI     关（没设 GTO_AI_KEY）：/api/ai/chat 回 404")
    else:
        print(f"AI     开：{a.endpoint}")
        reg = a.registry
        if reg is not None and reg.config is not None:
            print(f"AI     agent 提示词 {reg.root}：{reg.describe(reg.config)}（改文件自动热加载）")
        else:
            print(f"⚠️  AI agent 提示词 {reg.root if reg else '?'} 读不了（{reg.error if reg else '没有注册表'}）："
                  "带 X-Gto-Agent 的请求回 503")
        print(f"AI     agent：Pro 每天 {a.pro_daily_questions} 个问题、免费 {a.free_daily_questions} 个，"
              f"每个问题最多 {a.turn_calls} 次模型调用")
        print(f"AI     旧路（不带 X-Gto-Agent）：{a.model}，thinking 关，max_tokens {a.max_tokens}；"
              f"Pro 每天 {a.pro_daily} 次、免费 {a.free_daily} 次（模型调用次数）")
        if b is None:
            print("⚠️  付费关着，AI 谁都能用（记在 local 名下）—— 只在本机这么跑")
        print(f"存档   {archive_note}")
    print(f"本机   http://127.0.0.1:{args.port}")
    if host != "127.0.0.1":
        print(f"手机   http://{lan_ip()}:{args.port}   （同一个 Wi-Fi）")
        print("⚠️  这个服务没有鉴权，任何能连到这个地址的人都能查库。别在公共网络上开。")
    if Handler.ai is not None and Handler.ai.archive is not None:
        Handler.ai.archive.start()
    ThreadingHTTPServer((host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
