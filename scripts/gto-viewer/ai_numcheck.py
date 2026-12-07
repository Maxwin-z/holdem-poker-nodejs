"""数字核对器（ai_agent/2/CONTRACT.md §5）：回复里的百分比、bb、组合数、小数，
要能在这次请求的工具结果 / 用户的话 / 系统提示词里找到，或者由它们做简单算术得到。
找不到的记下来（存档的 ungrounded_numbers 列、评测脚本都用这一份，不要复制）。

只用标准库。只做统计用，不拦回复。
"""

import re

_FULLWIDTH = str.maketrans("０１２３４５６７８９．％", "0123456789.%")

# 先抹掉的「假数字」：牌、手牌类、位置、3-bet、6-max、100bb、加注倍数、年份
_IGNORE = [
    re.compile(r"(?:[2-9TJQKA][shdc]){1,5}"),                 # Ah7h2c、KhQh
    # A3s、72o、TT、TT+（后面紧跟单位的 "55%"、"22 个组合" 不算手牌）
    re.compile(r"(?<![\d.\w])[2-9TJQKA]{2}[so]?\+?(?![\w%.]|\s*(?:%|bb|combo|个|组合|大盲))", re.I),
    re.compile(r"UTG\s*\+\s*\d", re.I),
    re.compile(r"\b\d\s*-?\s*bet", re.I),                      # 3-bet、4bet
    re.compile(r"\b\d\s*-?\s*max\b", re.I),                    # 6-max、8max
    re.compile(r"\d\s*人桌"),
    re.compile(r"\b100\s*bb\b", re.I),
    re.compile(r"\b\d+(?:\.\d+)?\s*[x×](?![a-z])", re.I),      # 2.5x
    re.compile(r"\b(?:19|20)\d\d\b"),
]

_PCT = re.compile(r"(\d+(?:\.\d+)?)\s*%")
_BB = re.compile(r"(\d+(?:\.\d+)?)\s*(?:bb\b|个大盲|大盲)", re.I)
_COMBOS = re.compile(r"(\d+(?:\.\d+)?)\s*(?:combos?\b|个组合|组合)", re.I)
_DECIMAL = re.compile(r"(?<![\d.])(\d+\.\d+)(?![\d.]|\s*(?:%|bb|x|×|个大盲|大盲|combo|个组合|组合))", re.I)
_ANY = re.compile(r"\d+(?:\.\d+)?")

_MAX_SOURCE_NUMBERS = 600   # 两两加减是平方级，太长的上下文截断


def _scrub(text):
    text = text.translate(_FULLWIDTH)
    for pattern in _IGNORE:
        text = pattern.sub(" ", text)
    return text


def _tokens(reply):
    """回复里要核对的数：[(写法, 值, 小数位数, 是不是百分比)]，按出现顺序。"""
    text = _scrub(reply)
    found = []
    for kind, pattern in (("pct", _PCT), ("bb", _BB), ("combos", _COMBOS), ("dec", _DECIMAL)):
        for m in pattern.finditer(text):
            raw = m.group(1)
            decimals = len(raw.split(".")[1]) if "." in raw else 0
            found.append((m.start(), m.group(0).strip(), float(raw), decimals, kind == "pct"))
    found.sort()
    return [(written, value, decimals, pct) for _, written, value, decimals, pct in found]


_SRC_PCT = re.compile(r"(\d+(?:\.\d+)?)\s*%")


def _source_numbers(sources):
    """来源里的数，分两类：带 % 的（频率、胜率、下注尺寸）和其余的（EV、bb、组合数、SPR……）。"""
    pcts, others = [], []
    seen_p, seen_o = set(), set()
    for s in sources:
        if not isinstance(s, str):
            continue
        text = _scrub(s)
        pct_spans = []
        for m in _SRC_PCT.finditer(text):
            pct_spans.append(m.span(1))
            v = float(m.group(1))
            if v not in seen_p and len(pcts) < _MAX_SOURCE_NUMBERS:
                seen_p.add(v)
                pcts.append(v)
        for m in _ANY.finditer(text):
            if m.span() in pct_spans:
                continue
            v = float(m.group(0))
            if v not in seen_o and len(others) < _MAX_SOURCE_NUMBERS:
                seen_o.add(v)
                others.append(v)
    return pcts, others


def _pairs(nums, with_sum):
    out = set()
    for i, a in enumerate(nums):
        for b in nums[i + 1:]:
            out.add(abs(a - b))
            if with_sum:
                out.add(a + b)
    return out


def _candidates(pcts, others):
    """(百分比的候选, 其余数的候选)。百分比只和百分比算，其余只和其余算。"""
    pc = set(pcts) | _pairs(pcts, with_sum=True)
    for a in pcts:
        pc.add(100 - a)
        if 0 < a <= 400:                        # 当作下注占底池的百分比
            pc.add(100 * a / (100 + 2 * a))      # 跟注要的胜率（底池赔率）
            pc.add(100 * 100 / (100 + a))        # MDF
    for a in others:
        if 0 < a <= 1:
            pc.add(a * 100)                      # 0.55 → 55%
    oc = set(others) | _pairs(others, with_sum=True)
    oc |= {a / 100 for a in pcts}
    return pc, oc


def ungrounded(reply, sources):
    """回复里找不到出处的数（按写法、按出现顺序、去重）。"""
    if not isinstance(reply, str) or not reply:
        return []
    tokens = _tokens(reply)
    if not tokens:
        return []
    pc, oc = _candidates(*_source_numbers(sources))
    pc, oc = sorted(pc), sorted(oc)
    out = []
    for written, value, decimals, pct in tokens:
        tol = 10 ** -decimals + 1e-9
        if not _near(pc if pct else oc, value, tol) and written not in out:
            out.append(written)
    return out


def _near(sorted_values, x, tol):
    lo, hi = 0, len(sorted_values)
    while lo < hi:
        mid = (lo + hi) // 2
        if sorted_values[mid] < x - tol:
            lo = mid + 1
        else:
            hi = mid
    return lo < len(sorted_values) and sorted_values[lo] <= x + tol
