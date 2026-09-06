# 兜底引擎重蒸馏流水线（工作计划阶段 2）

目标：把兜底引擎里面对下注亏 2–3% 底池的 PokerBench 蒸馏网，换成用**我们自己的求解数据**、
以**完整混合分布**为目标训练的策略网，验收口径是 EV 损失（≤ 0.5% 底池均值、≤ 1.5% 最差）。

```
build_dataset.py   求解结果 → JSONL（每个决策点每手牌一行：局面 + 动作菜单 + 混合频率 + 到达权重）
encode.ts          JSONL → 特征张量。用现网引擎自己的 encodeSpot（51 维）+ 6 维（SPR、底池 bb、
                   跟注比例、本街下注次数、位置、上街进攻方）；目标是 9 个固定槽位
                   [fold, check, call, bet≤45%, bet≤90%, bet≤140%, bet>140%, raise, allin] 的分布 + 合法掩码
train.py           PyTorch MLP 57→256→128→9，KL 到目标分布（只在合法槽位上），按牌面分组留出验证/测试，早停
eval.js            用 scripts/gto-research/harness.js 的 EV 表给训练好的策略打分（槽位 → 节点动作：按标签/最近尺寸）
```

## 试点（2026-09-02，本机数据）

数据：本次研究解出的 19 个面的 EV 表（8 个 S1 翻牌面 × 4 节点、六人桌/挤压/S2 范围解、25 个转牌节点 × 3 节点），
99,137 行。留出 AcKd7h、QcQd4h、Kc9d6h 三个面（33,655 行，68 个决策点）。

```
python3 scripts/gto-distill/build_dataset.py --ev-tables <flop-out> --tables <tables> --out pilot.jsonl
TS_NODE_TRANSPILE_ONLY=1 npx ts-node scripts/gto-distill/encode.ts pilot.jsonl out/pilot
python3 scripts/gto-distill/train.py --data out/pilot --out out/model.json --holdout AcKd7h,QcQd4h,Kc9d6h
node scripts/gto-distill/eval.js out/model.json <tables> <flop-out>
```

| | 训练面（111 节点） | 留出面（68 节点） | 现网引擎（参考，§3.6/§3.8） |
|---|---|---|---|
| EV 损失均值 | 0.53% 底池 | **1.04%** | 转牌面对下注 2.27%，翻牌面对 c-bet 1.4–1.9%，c-bet 1.0%，根 0.7% |
| 最差节点 | 3.4% | 6.7%（翻牌面对 75% c-bet） | 12% |
| 按节点类型（留出） | | 根 0.8%，c-bet 0.9%，转牌面对下注 1.3%，翻牌面对 33% 0.9%，**翻牌面对 75% 5.8%** | |

结论：流水线端到端跑通；只用 7 个面训练，留出面上转牌和 c-bet 节点已经和现网引擎持平或更好，
翻牌「面对 75% c-bet」是数据不足的典型症状（训练集里这类节点只有 7 个面）。特征标准化要给标准差设下限（`np.maximum(std, 0.05)`）：训练面里没有成对面时「成对面」这一维标准差为 0，留出的成对面会被放大到天文数字，修前留出损失 1.25%、KL 1670，修后 1.04%、KL 0.53。
**不上线**——要等全库数据（下一节）。

## 全量数据（云端 / 挂库盘的机器）

```
python3 scripts/gto-distill/build_dataset.py --gtof-dir /Volumes/mxSSD/gto-library/v1 --scenarios S1,S2,S3 --out full.jsonl
```

`.gtof` 走的是 LIBRARY_V1 §6 的格式（翻牌 + 转牌全部玩家节点，u8 量化），每个剧本几百万行；
读取器只用了公开的头部/节点/边表布局，和 `pipeline/scripts/gtof.py` 一致。
训练同上；验收用本仓库的 EV 表（留出面 + 转牌 25 节点）：目标 ≤ 0.5% 均值、≤ 1.5% 最差。

## 接入引擎（数据合格后）

1. `src/gto/postflop/` 加一个推理路径：`model-v2.ts`（权重 JSON → base64 常量）+ `policy-v2.ts`（同 `encode.ts` 的特征、槽位 softmax）。
2. `engine.ts` 的 `decidePostflopNet`：用槽位分布替换现在的 5 动作头 + 尺寸头；槽位 → 当前合法动作按 `eval.js` 里的规则映射。
3. 守卫保持现在的默认（call floor 对模型路径已关）。
4. 回归：`npm run test:gto`、`scripts/gto-research/net-eval.ts` + `score-net.js`（转牌）、`flop-engine-eval.sh`（翻牌）、镜像配对。
