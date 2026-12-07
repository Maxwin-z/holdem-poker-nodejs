"""ai_numcheck 的单测：python3 -m unittest test_ai_numcheck"""

import json
import unittest

from ai_numcheck import ungrounded

TOOL = json.dumps({"status": "result", "range": {"strategy": {"check": "57%", "bet 33%": "43%"}},
                   "hands": {"A3s": {"ev_bb": {"bet 33%": 1.21, "bet 75%": 1.23}, "ev_gap_bb": 0.02}},
                   "node": {"pot_bb": 6.0, "spr": 16.2}, "range_combos": 512})


class NumCheckTest(unittest.TestCase):
    def test_quoted_numbers_are_grounded(self):
        self.assertEqual(ungrounded("范围 57% 过牌，A3s 打大注 EV 1.23bb，差 0.02bb。", [TOOL]), [])

    def test_invented_percentage(self):
        self.assertEqual(ungrounded("多人底池里这手牌大约 40% donk。", [TOOL]), ["40%"])

    def test_fake_numbers_ignored(self):
        text = "6 人桌 UTG+1 用 A3s 3-bet，100bb，翻牌 Ah7h2c，加注 2.5x，6-max 的 72o 和 TT+ 都弃。"
        self.assertEqual(ungrounded(text, []), [])

    def test_pot_odds_and_mdf_from_user_bet(self):
        user = "对手河牌下注 75% 池"
        # 跟注要 30% 胜率；MDF 57%
        self.assertEqual(ungrounded("你需要 30% 的胜率才够跟，MDF 约 57%。", [user]), [])

    def test_complement_and_difference(self):
        self.assertEqual(ungrounded("43% 下注、另外 57% 过牌；比过牌多 14%", [TOOL]), [])

    def test_rounding_tolerance(self):
        src = json.dumps({"x": "55.4%"})
        self.assertEqual(ungrounded("大约 55%", [src]), [])
        self.assertEqual(ungrounded("大约 58%", [src]), ["58%"])

    def test_bare_decimal_and_combos(self):
        self.assertEqual(ungrounded("SPR 16.2，对手 512 combos", [TOOL]), [])
        self.assertEqual(ungrounded("SPR 9.7，对手 300 个组合", [TOOL]), ["9.7", "300 个组合"])

    def test_pair_class_followed_by_unit_is_a_number(self):
        self.assertEqual(ungrounded("这里 55% 打大注", []), ["55%"])
        self.assertEqual(ungrounded("55 这手牌过牌", []), [])

    def test_fullwidth(self):
        self.assertEqual(ungrounded("大约３０％", []), ["30%"])

    def test_dedup_and_order(self):
        self.assertEqual(ungrounded("12% 然后 88% 再 12%", []), ["12%", "88%"])


if __name__ == "__main__":
    unittest.main()
