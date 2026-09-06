#!/usr/bin/env python3
"""牌力评估 —— 只回答「此刻摊牌谁大」和「牌型是什么」，不做权益模拟。

为什么不算权益：权益要枚举转牌河牌（1081 个跑道 × 对手几百个组合），要么慢要么带
蒙特卡洛噪声，而解释卡的价值恰恰在于**每个数字都是精确的**。这里给的三样都是确定的：

1. 五张（或六张）牌的摊牌大小 —— 用来排序，不用来估未来。
2. 牌型的中文说法（顶对 / 口袋对被两张帽子压 / …），按牌面相对位置判定。
3. 听牌标记（同花听、两头顺、卡顺、后门同花）——只标结构，不折算成权益。

「此刻领先对手范围的百分之多少」用 1 的排序算，是个事实；「胜率」不是这个文件的事。
"""

RANKS = "23456789TJQKA"
CAT_NAMES = ["高牌", "一对", "两对", "三条", "顺子", "同花", "葫芦", "四条", "同花顺"]


def rank_of(card):
    return RANKS.index(card[0].upper())


def parse(cards):
    return [(rank_of(c), c[1].lower()) for c in cards]


def _straight_high(rank_set):
    """返回顺子的最大张（0=2 … 12=A）；没有顺子返回 None。轮子按 5 高算。"""
    for hi in range(12, 2, -1):
        if all((hi - i) in rank_set for i in range(5)):
            return hi
    if {12, 0, 1, 2, 3} <= rank_set:      # A2345
        return 3
    return None


def eval5(cards):
    """五张牌 → (类别, 比较用的次序元组)。数值越大越强。"""
    rs = sorted((r for r, _ in cards), reverse=True)
    suits = [s for _, s in cards]
    counts = {}
    for r in rs:
        counts[r] = counts.get(r, 0) + 1
    # 先按张数再按点数排，这样 (3,3,3,2,2) 的比较次序天然正确
    groups = sorted(counts.items(), key=lambda kv: (-kv[1], -kv[0]))
    shape = tuple(n for _, n in groups)
    order = tuple(r for r, _ in groups)
    flush = len(set(suits)) == 1
    sh = _straight_high(set(rs))

    if flush and sh is not None:
        return 8, (sh,)
    if shape == (4, 1):
        return 7, order
    if shape == (3, 2):
        return 6, order
    if flush:
        return 5, tuple(rs)
    if sh is not None:
        return 4, (sh,)
    if shape == (3, 1, 1):
        return 3, order
    if shape == (2, 2, 1):
        return 2, order
    if shape == (2, 1, 1, 1):
        return 1, order
    return 0, tuple(rs)


def strength(hole, board):
    """手牌 + 公共牌（3 或 4 张）→ 可比较的强度键。"""
    cards = parse(list(hole) + list(board))
    if len(cards) == 5:
        return eval5(cards)
    best = None
    for i in range(len(cards)):                      # 六张取最好的五张
        five = cards[:i] + cards[i + 1:]
        v = eval5(five)
        if best is None or v > best:
            best = v
    return best


def describe(hole, board):
    """牌型的中文说法 + 听牌标记。hole/board 都是 ['Ah','Kd'] 这种写法。"""
    h = parse(hole)
    b = parse(board)
    cat, _ = strength(hole, board)
    hr = sorted((r for r, _ in h), reverse=True)
    br = sorted((r for r, _ in b), reverse=True)
    name = CAT_NAMES[cat]
    detail = ""

    if cat == 1 and hr[0] == hr[1]:                  # 口袋对
        over = sum(1 for r in br if r > hr[0])
        detail = ("超对" if over == 0 else
                  f"口袋对，被 {over} 张帽子压（场上第 {over + 1} 大对子）")
    elif cat == 1:
        paired = next((r for r in hr if r in br), None)
        if paired is None:
            # 对子在牌面上（比如 KQ 打 8 8 A），自己其实一手空气 —— 不能写成「对子」
            over = sum(1 for r in hr if r > br[0])
            detail = "没成对，对子在牌面上" + (f"，{over} 张帽子" if over else "")
        else:
            pos = br.index(paired)
            kicker = RANKS[max(r for r in hr if r != paired)] if len(set(hr)) > 1 else ""
            detail = ["顶对", "中对", "底对"][min(pos, 2)] + (f"，{kicker} 踢脚" if kicker else "")
    elif cat == 0:
        over = sum(1 for r in hr if r > br[0])
        detail = f"高牌（{over} 张帽子）" if over else "高牌，没盖过牌面"
    elif cat == 2:
        counts = {}
        for r, _ in h + b:
            counts[r] = counts.get(r, 0) + 1
        pairs = sorted((r for r, n in counts.items() if n >= 2), reverse=True)[:2]
        used = [r for r in pairs if r in hr]
        detail = ("两对，都在牌面上" if not used else
                  "两对，两张手牌都用上" if len(used) == 2 else "两对")
    elif cat == 3:
        detail = "暗三条" if hr[0] == hr[1] else "明三条"

    draws = []
    for suit in "cdhs":
        n = sum(1 for _, s in h + b if s == suit)
        mine = sum(1 for _, s in h if s == suit)
        if n == 4 and mine >= 1:
            draws.append("同花听牌")
        elif n == 3 and mine >= 1 and len(b) == 3:
            draws.append("后门同花")
    if cat < 4:                                      # 已经成顺就不用再标听牌
        rset = {r for r, _ in h + b}
        outs = {r for r in range(13) if r not in rset
                and _straight_high(rset | {r}) is not None
                # 只算用到自己手牌的顺子，公共牌自己成顺不算听牌
                and _straight_high({x for x, _ in b} | {r}) is None}
        # 按补牌张数说，不说「两头/双卡」—— 两者张数一样，而张数是算得出来的事实
        if outs:
            draws.append(f"顺子听牌（{4 * len(outs)} 张补牌）")

    return {"category": name, "detail": detail, "draws": draws}
