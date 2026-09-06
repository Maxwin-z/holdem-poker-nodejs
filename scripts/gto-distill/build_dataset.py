#!/usr/bin/env python3
"""Build the distillation dataset: one row per (decision node, combo) with the solver's
full mixed strategy as the target.

Two sources, same output (JSONL, one object per line):

  --ev-tables <dir>     the EV-table dumps written by scripts/gto-research (ev_table.rs
                        JSON: flop-out/*_thin_m1.json) and the per-node turn tables
                        (tables/*.json) — the local pilot source
  --gtof-dir <dir>      the solve library itself (LIBRARY_V1 §6 GTOF v1 format: flop +
                        turn nodes of every scenario) — the full dataset, needs the
                        library volume or the cloud box that holds it

Row schema (everything the TypeScript encoder needs, nothing precomputed that could
drift from inference):
  board      "7c6c5cKd"            3–5 cards in the tree's canonical suit space
  street     "flop"|"turn"|"river"
  hero       "OOP"|"IP"
  hand       "AhKh"
  pot        chips in the middle at the node (solver chips, 20/bb)
  stack      chips behind (effective) at the node
  to_call    chips hero must add to call (0 when not facing a bet)
  bet_count  bets/raises so far on this street
  aggressor  true when hero was the last aggressor on the previous street
  scenario   "S1"|"S2"|...|"local"
  actions    solver labels at the node, e.g. ["Check","Bet(125)","Bet(208)"]
  target     frequencies aligned with actions (sum to 1)
  weight     reach weight of the combo at the node (0..1), for weighted training
  group      "<board>" — held-out splitting is by board so a test board is never seen

Usage:
  python3 build_dataset.py --ev-tables scripts/../flop-out --tables tables --out data/pilot.jsonl
  python3 build_dataset.py --gtof-dir /Volumes/mxSSD/gto-library/v1 --scenarios S1,S2,S3 --out data/full.jsonl [--limit-faces 50]
"""
import argparse
import glob
import json
import os
import struct
import sys
from pathlib import Path

RANKS = "23456789TJQKA"
SUITS = "cdhs"
CHIPS_PER_BB = 20


def label_amount(label: str):
    m = __import__("re").search(r"\((\d+)\)", label)
    return int(m.group(1)) if m else None


# ---------------------------------------------------------------- ev-table source

def rows_from_ev_table(path: str, scenario: str = "local"):
    """ev_table.rs dump (flop) or harness turn table -> rows."""
    d = json.load(open(path))
    if "nodes" in d:  # ev_table.rs format: several nodes, each with combos/sigma/reach
        meta = d["meta"]
        for n in d["nodes"]:
            yield from rows_from_node(n["board"].replace(" ", ""), n["street"], n["player"], n["pot"], n["stacks"], n["actions"], n["combos"], n["sigma"], n["reach"], scenario, n["line"])
    else:  # harness table: {id, player, pot, stacks, street, board, actions, rows:[{cards,reach,w,ev,sigma}]}
        combos = [r["cards"] for r in d["rows"]]
        sigma = [[r["sigma"][a] for r in d["rows"]] for a in range(len(d["actions"]))]
        reach = [r["reach"] for r in d["rows"]]
        board = (d["board"] if isinstance(d["board"], str) else "".join(d["board"])).replace(" ", "")
        # harness turn tables come from spr.js: __oopFacing tables face a 75% bet
        line = "check,bet:75" if "oopFacing" in os.path.basename(path) else ("check" if "ipCheck" in os.path.basename(path) else "")
        yield from rows_from_node(board, d.get("street", "turn"), d["player"], d["pot"], d["stacks"], d["actions"], combos, sigma, reach, scenario, line)


def rows_from_node(board, street, player, pot, stacks, actions, combos, sigma, reach, scenario, line):
    labels = []
    to_call = 0
    for a in actions:
        lab = a["label"] if isinstance(a, dict) else a
        amt = a.get("amount_to") if isinstance(a, dict) else label_amount(lab)
        if isinstance(a, dict) and amt is None and a.get("text"):
            # ev_table.rs writes "bet to 33.00" / "raise to 83.00"; all-in has no amount
            m = __import__("re").search(r"to ([\d.]+)", a["text"])
            amt = float(m.group(1)) if m else None
        if lab == "call" or lab == "Call":
            # the call amount is not on the action; recover it from a raise/bet sibling if present
            pass
        labels.append(canon_label(lab, amt))
    facing = any(l.startswith("Fold") for l in labels)
    if facing:
        # The dumps record the pot *including* the outstanding bet. The line that led
        # here names that bet as a percent of the pot before it ("check,bet:75"), so
        # pot_before = pot / (1 + p) and hero (with nothing in yet) must call p * pot_before.
        m = __import__("re").search(r"bet:(\d+(?:\.\d+)?)", line or "")
        pct = float(m.group(1)) / 100 if m else 0.75
        to_call = round(pot - pot / (1 + pct), 2)
    street_name = str(street).lower() if isinstance(street, str) else ["flop", "turn", "river"][int(street)] if isinstance(street, int) else str(street)
    if isinstance(street, str) and street.lower() not in ("flop", "turn", "river"):
        street_name = {"Flop": "flop", "Turn": "turn", "River": "river"}.get(street, street.lower())
    hero = "OOP" if int(player) == 0 else "IP"
    stack = min(stacks) if isinstance(stacks, (list, tuple)) else stacks
    for i, cards in enumerate(combos):
        w = reach[i]
        if not w or w <= 0:
            continue
        target = [sigma[a][i] for a in range(len(labels))]
        s = sum(target)
        if s <= 0:
            continue
        yield {
            "board": board,
            "street": street_name,
            "hero": hero,
            "hand": cards,
            "pot": pot,
            "stack": stack,
            "to_call": to_call,
            "bet_count": line.count("bet") + line.count("raise") if line else 0,
            "aggressor": False,
            "scenario": scenario,
            "actions": labels,
            "target": [t / s for t in target],
            "weight": float(w),
            "group": board[:6],
        }


def canon_label(label: str, amount):
    l = label.lower()
    if l.startswith("check"):
        return "Check"
    if l.startswith("fold"):
        return "Fold"
    if l.startswith("call"):
        return "Call"
    if l.startswith("allin") or l.startswith("all-in"):
        return f"AllIn({int(round(amount or 0))})"
    if l.startswith("bet"):
        return f"Bet({int(round(amount or 0))})"
    if l.startswith("raise"):
        return f"Raise({int(round(amount or 0))})"
    return label


# ---------------------------------------------------------------- gtof source

NODE_SIZE = 24
EDGE_SIZE = 8
KIND_PLAYER, KIND_CHANCE, KIND_TERMINAL = 0, 1, 2


class Gtof:
    """Minimal reader of the library's GTOF v1 file (LIBRARY_V1 §6)."""

    def __init__(self, path):
        b = Path(path).read_bytes()
        if b[:4] != b"GTOF":
            raise ValueError(f"{path}: bad magic")
        ver, hdr_len = struct.unpack_from("<II", b, 4)
        if ver != 1:
            raise ValueError(f"{path}: version {ver}")
        self.header = json.loads(b[12:12 + hdr_len].decode())
        o = 12 + hdr_len
        (n,) = struct.unpack_from("<I", b, o)
        o += 4
        self.nodes = [struct.unpack_from("<BBHIIIQ", b, o + i * NODE_SIZE) for i in range(n)]
        o += n * NODE_SIZE
        (m,) = struct.unpack_from("<I", b, o)
        o += 4
        self.edges = [struct.unpack_from("<II", b, o + i * EDGE_SIZE) for i in range(m)]
        self.blob = b[o + m * EDGE_SIZE:]
        self.action_sets = self.header["action_sets"]
        self.meta = self.header["meta"]
        self.combos = [self.header["combos_oop"], self.header["combos_ip"]]

    def kind(self, i):
        return self.nodes[i][0]

    def player(self, i):
        return self.nodes[i][1]

    def actions(self, i):
        return self.action_sets[self.nodes[i][5]].split("|")

    def children(self, i):
        _, _, n_act, _, first, _, _ = self.nodes[i]
        return self.edges[first:first + n_act]

    def strategy(self, i):
        """[action][hand] frequencies 0..1 (u8 quantised)."""
        kind, player, n_act, n_hands, _, _, off = self.nodes[i]
        out = []
        for a in range(n_act):
            row = self.blob[off + a * n_hands: off + (a + 1) * n_hands]
            out.append([x / 255.0 for x in row])
        return out


def card_id(c):
    return RANKS.index(c[0]) * 4 + SUITS.index(c[1])


def pair_index(a, b):
    if a > b:
        a, b = b, a
    return a * (101 - a) // 2 + b - 1


def rows_from_gtof(path: str, scenario: str, flop: str, pot0: int, eff0: int):
    """Walk the tree depth-first, tracking each player's own reach and the pot/stacks,
    and emit a row for every (player node, combo with reach > 0)."""
    t = Gtof(path)
    reach0 = []
    for side in (0, 1):
        w = [0.0] * 1326
        for combo in t.combos[side]:
            w[pair_index(card_id(combo[:2]), card_id(combo[2:]))] = 1.0
        reach0.append(w)
    stack = [None]

    def walk(node, board, street, reach, pot, stacks, bets, bet_count, last_aggr):
        kind = t.kind(node)
        if kind == KIND_TERMINAL:
            return
        if kind == KIND_CHANCE:
            for card, child in t.children(node):
                c = card_str(card)
                # a dealt card removes every combo holding it
                r2 = [list(reach[0]), list(reach[1])]
                for side in (0, 1):
                    for combo_i, cw in enumerate(r2[side]):
                        if cw and combo_has(combo_i, card):
                            r2[side][combo_i] = 0.0
                walk(child, board + c, street + 1, r2, pot, stacks, [0, 0], 0, last_aggr)
            return
        player = t.player(node)
        actions = t.actions(node)
        strat = t.strategy(node)
        combos = t.combos[player]
        outstanding = max(bets)
        to_call = outstanding - bets[player]
        # emit rows
        for hi, combo in enumerate(combos):
            idx = pair_index(card_id(combo[:2]), card_id(combo[2:]))
            w = reach[player][idx]
            if w <= 0:
                continue
            target = [strat[a][hi] for a in range(len(actions))]
            s = sum(target)
            if s <= 0:
                continue
            yield {
                "board": board,
                "street": ["flop", "turn", "river"][street],
                "hero": "OOP" if player == 0 else "IP",
                "hand": combo,
                "pot": pot,
                "stack": min(stacks),
                "to_call": to_call,
                "bet_count": bet_count,
                "aggressor": last_aggr == player,
                "scenario": scenario,
                "actions": actions,
                "target": [x / s for x in target],
                "weight": w,
                "group": flop,
            }
        # descend
        for a, (label_i, child) in enumerate(t.children(node)):
            label = actions[a]
            r2 = [list(reach[0]), list(reach[1])]
            for hi, combo in enumerate(combos):
                idx = pair_index(card_id(combo[:2]), card_id(combo[2:]))
                if r2[player][idx] > 0:
                    r2[player][idx] *= strat[a][hi]
            amt = label_amount(label)
            new_bets = list(bets)
            new_stacks = list(stacks)
            new_pot = pot
            nb = bet_count
            aggr = last_aggr
            if label.startswith("Bet") or label.startswith("Raise") or label.startswith("AllIn"):
                added = (amt or 0) - bets[player]
                new_bets[player] = amt or 0
                new_stacks[player] -= added
                new_pot += added
                nb += 1
                aggr = player
            elif label.startswith("Call"):
                added = outstanding - bets[player]
                new_bets[player] = outstanding
                new_stacks[player] -= added
                new_pot += added
            elif label.startswith("Fold"):
                continue
            yield from walk(child, board, street, r2, new_pot, new_stacks, new_bets, nb, aggr)

    yield from walk(0, flop, 0, reach0, pot0, [eff0, eff0], [0, 0], 0, 1)


def card_str(card_index: int) -> str:
    return RANKS[card_index >> 2] + SUITS[card_index & 3]


def combo_has(combo_index: int, card: int) -> bool:
    lo = 0
    while (lo + 1) * (101 - (lo + 1)) // 2 <= combo_index and lo < 51:
        lo += 1
    hi = combo_index - lo * (101 - lo) // 2 + 1
    return lo == card or hi == card


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ev-tables", help="directory of ev_table.rs dumps (*_thin_m1.json)")
    ap.add_argument("--tables", help="directory of harness turn tables (*.json)")
    ap.add_argument("--gtof-dir", help="library directory with <flop>_<scenario>.gtof")
    ap.add_argument("--scenarios", default="S1,S2,S3")
    ap.add_argument("--limit-faces", type=int, default=0)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    n = 0
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w") as out:
        if args.ev_tables:
            for p in sorted(glob.glob(os.path.join(args.ev_tables, "*_m1.json"))):
                scen = "S1" if "_S1_" in p else "6max" if "6max" in p else "squeeze" if "squeeze" in p else "S2" if "_S2_" in p else "local"
                for row in rows_from_ev_table(p, scen):
                    out.write(json.dumps(row) + "\n")
                    n += 1
        if args.tables:
            for p in sorted(glob.glob(os.path.join(args.tables, "*.json"))):
                for row in rows_from_ev_table(p, "S1"):
                    out.write(json.dumps(row) + "\n")
                    n += 1
        if args.gtof_dir:
            faces = 0
            for scen in args.scenarios.split(","):
                for p in sorted(glob.glob(os.path.join(args.gtof_dir, f"*_{scen}.gtof"))):
                    flop = os.path.basename(p).split("_")[0]
                    meta = json.load(open(p[:-5] + ".json"))["meta"] if os.path.exists(p[:-5] + ".json") else Gtof(p).meta
                    pot0 = int(round(meta["starting_pot_bb"] * CHIPS_PER_BB))
                    eff0 = int(round(meta["effective_stack_bb"] * CHIPS_PER_BB))
                    for row in rows_from_gtof(p, scen, flop, pot0, eff0):
                        out.write(json.dumps(row) + "\n")
                        n += 1
                    faces += 1
                    if args.limit_faces and faces >= args.limit_faces:
                        break
                    print(f"  {scen} {flop}: {n} rows so far", file=sys.stderr)
    print(f"wrote {n} rows -> {args.out}")


if __name__ == "__main__":
    main()
