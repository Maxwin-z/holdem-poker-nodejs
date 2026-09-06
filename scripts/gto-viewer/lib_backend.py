#!/usr/bin/env python3
"""策略库读取后端 —— 让同一份 `server.py` 在本机和 VPS 上都能跑。

两边的库不一样，读取器也不一样：

- **本机**：`/Volumes/mxSSD/gto-library/v1` 是明文 `.gtof`，读取器是本仓库的
  `src/server/gto-library/sidecar.py` + gto-trainer 的 `pipeline/scripts/bot.py`。
- **VPS**：`/opt/gto-library/v1all` 是 `.gtof.gz`（明文放不下），读取器是
  holdem-notebook 的 `gtolib`（自带透明解压，v2 服务用的就是它）。

两套读取器的能力完全一样，只是函数名不同。这个模块把它们收敛成同一组名字，
`server.py` 只认这一组 —— 这样线上和本机跑的是**同一份**服务端与页面，不是两个分叉。
"""

import sys
from pathlib import Path


class Backend:
    """统一后的读取接口。字段全部在子类的 __init__ 里绑好。"""

    name = "?"

    def load_tree(self, flop_canon, scenario):
        """取一棵树；库里没有这个面/剧本就返回 None。"""
        raise NotImplementedError

    def covered(self, scenario):
        raise NotImplementedError

    def reach(self, tree, history):
        """(每侧 1326 项的到达权重, 走到的节点)。"""
        raise NotImplementedError


class GtolibBackend(Backend):
    """VPS：holdem-notebook 的 gtolib。"""

    name = "gtolib"

    def __init__(self, lib_dir, app_dir, cache_size, scenario_ids=()):
        sys.path.insert(0, str(app_dir))
        from gtolib import canon, gtof                     # noqa: E402
        from gtolib.sidecar import ReachTracker            # noqa: E402

        # 不用 gtof.Library：它的 _stem 把剧本 ID 白名单写死成 notebook 那六个
        # （S1/S2/S3/S1H/S2H/S3H），传了 S1P/S2P/S2CC 也读不到，而那个白名单同时
        # 供 v2 服务用，不该为了速查去改别的仓库的部署文件。这里自己拼路径 +
        # 自己过白名单，两道门一道不少（牌面必须是规范形，剧本必须在本文件的表里）。
        self._dir = Path(lib_dir)
        self._ids = set(scenario_ids)
        self._cache = gtof.LruDict(cache_size)
        self._is_canon = canon.is_canon_flop
        self._resolve = gtof.resolve_gtof
        self._Tree = gtof.Tree
        self._ReachTracker = ReachTracker
        self._gtof = gtof
        self.canon_with_perm = canon.canon_with_perm
        self.apply_perm_card = canon.apply_perm_card
        self.apply_perm_hand = canon.apply_perm_hand
        self.hand_class = gtof.hand_class
        self.combo_slot = gtof.combo_pair_index
        self.card_text = gtof.card_text
        self.translate = gtof.translate
        self.KIND_PLAYER = gtof.KIND_PLAYER
        self.KIND_CHANCE = gtof.KIND_CHANCE
        self.KIND_TERMINAL = gtof.KIND_TERMINAL

    def _stem(self, flop_canon, scenario):
        if not self._is_canon(flop_canon):
            raise ValueError(f"非法牌面（不是规范形）：{flop_canon!r}")
        if self._ids and scenario not in self._ids:
            raise ValueError(f"未知剧本 {scenario!r}")
        return f"{flop_canon}_{scenario}"

    def load_tree(self, flop_canon, scenario):
        key = (flop_canon, scenario)
        if key in self._cache:
            return self._cache[key]
        p = self._resolve(self._dir / f"{self._stem(flop_canon, scenario)}.gtof")
        if not p.exists():
            return None
        tree = self._Tree(p)
        self._cache[key] = tree
        return tree

    def covered(self, scenario):
        return sorted({p.name.split(".gtof")[0].rsplit("_", 1)[0]
                       for p in self._dir.glob(f"*_{scenario}.gtof*")})

    def reach(self, tree, history):
        return self._ReachTracker(tree).weights_at(history)


class LocalBackend(Backend):
    """本机：本仓库的 sidecar + gto-trainer 的 bot.py。"""

    name = "sidecar+bot"

    def __init__(self, lib_dir, pipeline_scripts, cache_size):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] /
                               "src" / "server" / "gto-library"))
        import sidecar as sc                                # noqa: E402

        self._sc = sc
        self._side = sc.Sidecar(str(lib_dir), str(pipeline_scripts), cache_size)
        self._bot = self._side.bot
        self.canon_with_perm = sc.canon_with_perm
        self.apply_perm_card = sc.apply_perm_card
        self.apply_perm_hand = sc.apply_perm_hand
        self.hand_class = sc.hand_class
        self.combo_slot = lambda combo: sc.pair_index(sc.card_id(combo[:2]),
                                                      sc.card_id(combo[2:]))
        self.card_text = lambda i: sc.RANKS_ALL[i // 4] + sc.SUITS_ALL[i % 4]
        self.translate = self._bot.translate
        self.KIND_PLAYER = self._bot.KIND_PLAYER
        self.KIND_CHANCE = self._bot.KIND_CHANCE
        self.KIND_TERMINAL = self._bot.KIND_TERMINAL

    def load_tree(self, flop_canon, scenario):
        tree, _, _ = self._side.lib.load(flop_canon, scenario)
        return tree

    def covered(self, scenario):
        return self._side.lib.covered(scenario)

    def reach(self, tree, history):
        return self._sc.ReachTracker(tree, self._bot).weights_at(history)


def make_backend(lib_dir, cache_size, gtolib_app=None, pipeline_scripts=None,
                 scenario_ids=()):
    """给了 gtolib 的目录就用它（VPS），否则用本机那套。"""
    if gtolib_app and (Path(gtolib_app) / "gtolib").is_dir():
        return GtolibBackend(lib_dir, gtolib_app, cache_size, scenario_ids)
    if pipeline_scripts and Path(pipeline_scripts).is_dir():
        return LocalBackend(lib_dir, pipeline_scripts, cache_size)
    raise SystemExit(
        "找不到任何读取器：给 --gtolib（holdem-notebook 的 services/library 目录，"
        "VPS 上是 /opt/gto-library-v2/app）或 --pipeline-scripts（gto-trainer 的 "
        "pipeline/scripts）其中之一。")
