# GTO 数据清单（截至 2026-09-05）

这份文档只回答一件事：**到今天为止，我们自己跑出来的 GTO 数据有哪些、在哪、什么质量、
哪里还是空的。** 方法与结论见 `GTO_RESEARCH_2026-09.md`，接入方式见
`GTO_LIBRARY_INTEGRATION.md`，云端跑法见 `CLOUD_RUNBOOK_2026-09.md`。

数字全部是本次盘点当场从文件里量的（`/Volumes/mxSSD/gto-library/v1` 的 15,795 个
`.json` 全量扫描 + `.gtof` 头部读取），不是从旧文档抄的。

---

## 0. 一句话

| 类别 | 内容 | 体积 |
|---|---|---|
| **翻后策略库** | 9 条翻前线 × 1755 个规范翻牌面 = **15,795 个求解树**，全部可利用度 ≤ 0.5% 底池 | 118 GB |
| **翻前表** | 自算的单挑 100bb 图表（不动点法）+ 自算的推弃 Nash 表（4 张 × 6 个深度） | 22 KB 源码 |
| **派生产物** | 习题池 3051 道 + EV 缓存；上线中的蒸馏策略网络；未上线的重蒸馏试点 | 1.2 GB |
| **研究测量数据** | SPR 容差、借用代价、延迟、覆盖率、网络评分等 26 份 | 67 MB |

**注意：六条新线目前只在本机和 U 盘上，线上库还是旧的三条。**

---

## 1. 翻后策略库 v1

### 1.1 九条线

面数全部是 1755（所有规范同构翻牌面，代表面实测不能替，见研究文档 §3.9）。

| 剧本 | 翻前线 | 底池 | 有效筹码 | SPR | 范围来源 | 体积（.gtof） |
|---|---|---|---|---|---|---|
| **S1** | SB open 2.5x, BB call | 5 bb | 97.5 bb | 19.5 | 参考图表（六人桌口径借用） | 37 GB |
| **S2** | SB open 2.5x, BB 3-bet 10bb, SB call | 20 bb | 90 bb | 4.5 | 同上 | 3.0 GB |
| **S3** | … SB 4-bet 22bb, BB call | 44 bb | 78 bb | 1.8 | 同上 | 0.31 GB |
| **S1H** | SB open 2.5x, BB call | 5 bb | 97.5 bb | 19.5 | **自算**单挑不动点范围 | 46 GB |
| **S2H** | SB open 2.5x, BB 3-bet 10bb, SB call | 20 bb | 90 bb | 4.5 | **自算**单挑不动点范围 | 4.8 GB |
| **S3H** | … SB 4-bet 22bb, BB call | 44 bb | 78 bb | 1.8 | **自算**单挑不动点范围 | 0.91 GB |
| **S1P** | SB open 3bb, BB call（开池方无位置） | 6 bb | 97 bb | 16.2 | 六人桌图表（vendored GreenCharts） | 19 GB |
| **S2P** | CO open 2.5bb, BTN 3-bet 8bb, CO call | 17.5 bb | 92 bb | 5.3 | 同上 | 3.2 GB |
| **S2CC** | BTN open, SB 3-bet 10bb, BB 冷跟, BTN 弃 | 22.5 bb | 90 bb | 4.0 | 同上 | 3.1 GB |

三组的用途不同：

- **S1/S2/S3（2026-08 跑的）**：范围移植自参考项目的图表
  （`gto-poker-overlay/src/core/ranges/preflop-charts.ts`），是**六人桌口径**套在单挑上。
  能用，但范围本身不自洽 —— 这正是后来重算 H 组的原因。现在只作**借用**用，标 `approx`。
- **S1H/S2H/S3H（2026-09-02～04 跑的）**：范围是我们自己用不动点法算出来的单挑 100bb
  到达范围（见 §3.1）。**单挑桌的首选**，因为翻前表和翻后树解的是同一个博弈。
- **S1P/S2P/S2CC（2026-09-04～05 跑的）**：六人桌里最常见的三条翻前线，范围取自
  六人桌图表（即 §3.3 那份 vendored 的 GreenCharts，许可依赖在这里）。按线型直方图，
  这三条覆盖了「库不支持的翻前线」里的 36% + 27% + 22% = 85%。

### 1.2 树的规模与下注菜单

节点数由菜单和几何决定，与范围无关（所以 S1 和 S1H 完全相同）。

| 剧本 | flop 菜单 | turn | river | 加注 | 总节点 | 玩家节点 | 组合数中位（OOP / IP） |
|---|---|---|---|---|---|---|---|
| S1 | 33%, 75% | 75%, 125% | 75%, 150% | 2.5x | 31,380 | 11,294 | 622 / 782 |
| S1H | 同上 | 同上 | 同上 | 2.5x | 31,380 | 11,294 | **740 / 1038** |
| S1P | 33%, 75% | 75%, 125% | 75%, 150% | 2.5x | 26,676 | 9,726 | 505 / 309 |
| S2 | 33%, 66% | 66% | 66% | 2.5x | 9,018 | 3,546 | 107 / 252 |
| S2H | 同上 | 同上 | 同上 | 2.5x | 9,018 | 3,546 | 238 / 384 |
| S2P | 33%, 66% | 66% | 66% | 2.5x | 8,424 | 3,348 | 121 / 305 |
| S2CC | 33%, 66% | 66% | 66% | 2.5x | 8,730 | 3,450 | 347 / 53 |
| S3 | 33%, 66% | 66% | 66% | 2.5x | 3,420 | 1,484 | 9 / 43 |
| S3H | 同上 | 同上 | 同上 | 2.5x | 3,420 | 1,484 | 74 / 210 |

组合数是**去掉牌面占用后的实际数**，各面不同，这里给 1755 个面的中位数。
菜单是 2026-08-12 A/B 定稿的：S1 后街两档是两个真实不同的下注，砍成单档 EV 差 0.031bb；
S2/S3 的 turn/river 单档，因为第二档会被截成 all-in，求解器按 `add_allin_threshold=1.5`
自动补回 all-in 分支，实测 EV 差 ≤ 0.029bb，省 44% 算力。

### 1.3 质量（15,795 个解，全量扫描）

| 剧本 | 可利用度中位 | 超 0.5% 的解 | 迭代中位 / 最大 | 跑满 1000 上限 | EV 守恒失败 | 单解墙钟合计 | 文件日期 |
|---|---|---|---|---|---|---|---|
| S1 | 0.446% | **0** | 250 / 575 | 0 | 0 | 792.7 h | 08-14 → 08-16 |
| S1H | 0.448% | **0** | 250 / 550 | 0 | 0 | 725.4 h | 09-02 → 09-04 |
| S1P | 0.452% | **0** | 225 / 475 | 0 | 0 | 271.4 h | 09-04 → 09-05 |
| S2 | 0.380% | **0** | 100 / 250 | 0 | 0 | 176.1 h | 08-16 |
| S2H | 0.375% | **0** | 125 / 250 | 0 | 0 | 30.9 h | 09-02 |
| S2P | 0.392% | **0** | 125 / 250 | 0 | 0 | 15.8 h | 09-04 |
| S2CC | 0.391% | **0** | 125 / 225 | 0 | 0 | 13.9 h | 09-04 |
| S3 | 0.333% | **0** | 100 / 200 | 0 | 0 | 7.0 h | 08-16 |
| S3H | 0.321% | **0** | 100 / 200 | 0 | 0 | 3.1 h | 09-02 |

- **没有一个解是跑到迭代上限交货的** —— 全部主动收敛到 0.5% 目标以下。
- **EV 守恒（OOP 均值 + IP 均值 = 底池）15,795 个全过**，0 失败。
- 「单解墙钟合计」= 每个解自己的 `elapsed_secs` 相加，**多数是 8 线程口径**（云机 8 线程，
  本机有 4/10 线程的批次），不是核时，也不代表实际日历时间 —— 最多 8 台 32 核 AutoDL
  机器并行，六条新线的日历时间约 3 天。总计 ≈ **2,036 求解小时**。
- 文件日期取的是 U 盘上的 mtime，含拷贝时间，只用来分辨批次。
- 求解器：`postflop-solver` commit `9d1509fe`（ucsandman/postflop，MIT），
  `chips_per_bb=20`、`rake=0`、`merging_threshold=0.1`、`raise_cap=3`、
  `add_allin_threshold=1.5`、`force_allin_threshold=0.15`。旧三条的配置指纹 `acad3dbbf470c5fa`。

### 1.4 各线的范围

范围决定了「这棵树假设对手拿着什么」，也决定了随机发牌时**多大比例的手牌查不到**。

下面的类型数是**从 1755 棵树里 40 个面的 `combos_oop` / `combos_ip` 取并集**数出来的
（即树里真实存在的手牌），对六条有范围定义文件的线，数出来的值与定义文件逐个吻合。

| 剧本 | OOP 类型数 | IP 类型数 | 范围怎么来的 | 定义在哪 |
|---|---|---|---|---|
| S1 | 104 | 132 | OOP = BB 跟注集 − BB 3-bet 集；IP = SB 开池集（83% 加注） | `gto-trainer/pipeline/src/scenarios.rs` |
| S2 | 23 | 50 | OOP = BB 3-bet 集；IP = SB 跟 3-bet 集 − SB 4-bet 集 | 同上 |
| S3 | **2**（JJ, AQs / 10 组合） | 8（QQ+, AKs, AKo, A5s, A4s, A3s） | 图表直接给 | 同上 |
| S1H | 115 | 156 | 不动点迭代输出（带混合频率） | `docs/gto-research-data/hu-preflop/hu100-scenarios.json` |
| S2H | 38 | 66 | 同上 | 同上 |
| S3H | 13 | 32 | 同上 | 同上 |
| S1P | 90 | 33 | 六人桌图表的 0/1 集合 | `docs/cloud/scenarios-6max.json` |
| S2P | 27 | 63 | 同上 | 同上 |
| S2CC | 73 | 13 | 同上 | 同上 |

旧三条的范围字符串是「优先级排序的动作集」不是到达范围（`BB_VS_OPEN_CALL` 含 A2s+，
但其中 ATs+ 实际会 3-bet，永远不会以 call 身份到达 SRP 翻牌），所以定义里做了逐组合减法。

H 组的范围带**混合频率**（如 `KTo:0.955`），六人桌那三条是纯 0/1 集合。

这张表的产品含义（`GTO_LIBRARY_REPORT.md` §2.2 实测）：随机发牌下 S1 约 37% 的手牌
落在范围外、S2 约 91%、S3 几乎 100%。**正确做法是发牌阶段就按翻前范围抽牌**，不是发完
再查表。H 组把范围放宽了不少（S1H 的 IP 是 1038 组合 vs S1 的 782），这一层损耗会小得多。

---

## 2. 文件格式

每个解两个文件，共 31,590 个：

**`{面}_{剧本}.gtof`** —— 全树策略，机器人用。GTOF v1 二进制：

```
"GTOF" 4B | version u32 | hdr_len u32 | header JSON | n_nodes u32 |
nodes n×24B | n_edges u32 | edges n×8B | blob（u8 量化策略，[动作][手牌] 行主序）
```

- `NodeRec`：`kind:u8(0=玩家 1=发牌 2=终局), player:u8, n_actions:u16, n_hands:u32,
  first_edge:u32, action_set:u32, strat_off:u64`
- header JSON 含 `depth`（**全部是 `Turn`**）、`meta`（完整求解配置）、`action_sets`、
  `combos_oop` / `combos_ip`（手牌顺序，策略数组按此对齐）
- 策略量化到 u8，最大误差 1/510 ≈ 0.2%，远小于收敛噪声
- 读取器：`gto-trainer/pipeline/scripts/gtof.py`（带校验），查询层 `bot.py`

**`{面}_{剧本}.json`** —— 根节点 + 元数据，复盘 / 审计用（约 90 KB）：
`meta`（配置、可利用度轨迹、耗时、内存、求解器 commit）、`checks`（双方均 EV、均权益、
EV 守恒）、`root`（动作、聚合频率、逐组合策略与 EV）。

**新旧格式差一处**（下游读取要注意）：旧的 S1/S2/S3 根节点只有 OOP 一侧
（`combos` / `ev_bb`），**六条新线多了 `ip_combos` / `ip_ev_bb` / `ip_normalized_weights`**。

`meta.compression` 是逐个解记的（求解器的压缩存储模式，按当时机器内存决定，不是剧本属性）：
S1 1456/1755、S1H 1486/1755、S1P 286/1755 为 true，S2/S3 系列全部 false。
可利用度是在实际存储精度下量的，所以这个标志不影响 §1.3 的验收。

**花色置换必须和牌面一起做** —— 库里只有 1755 个规范面，真实牌面要先归一，手牌和转牌
必须过同一个置换。这一层在 `src/server/gto-library/sidecar.py` 里做，调用方只管传真实牌。
漏了不会报错，只会静默查到别的手牌（KhQh4h 上的 Ah2h 是坚果同花听，不置换会被当成
两张无关红桃）。

---

## 3. 翻前数据

### 3.1 单挑 100bb 图表（自算）—— `src/gto/preflop/data/hu100.ts`

不动点法算出来的：解翻后 → 取根节点 EV → 更新翻前范围 → 再解，直到范围不动。

- 方法：`scripts/gto-research/hu-preflop.py`，**5 轮（r0–r4）× 20 个加权代表面**，
  阻尼 0.5，两台云机跑
- 尺寸：开池 2.5bb / 3-bet 10bb / 4-bet 22bb / 5-bet all-in
- 第 4 轮（即出货的这版）的聚合频率，直接读自 `round-4.json`：

  | 结点 | 频率 |
  |---|---|
  | SB 开池 | 加注 85.9% / 弃 14.1% |
  | BB 面对开池 | 弃 31.3% / 跟 52.4% / 3-bet 16.3% |
  | SB 面对 3-bet | 弃 65.1% / 跟 29.0% / 4-bet 5.9% |
  | BB 面对 4-bet | 弃 50.4% / 跟 16.9% / 全下 32.7% |
  | SB 面对 5-bet | 弃 47.6% / 跟 52.4% |

  都落在公开求解值区间内。第 4 轮各表的移动量还有 1.9%–5.3%（`round-4.json` 的 `moved`），
  **没有严格收敛**，只是移动量已经小于翻后解本身的噪声。
- 产出 5 张表：`SB-RFI`(156)、`BB-vs-open-SB`(138)、`SB-vs-3bet-BB`(80)、
  `BB-vs-4bet-SB`(24)、`SB-vs-5bet-BB`(10)
- 原始数据：`docs/gto-research-data/hu-preflop/`（round-0…4.json、hu100-charts.json、
  hu100-scenarios.json、hu100-solver-ranges.json、每轮的 solve-mirror，共 66 MB）
- **已接入**：两人桌翻前默认用这套表（`GTO_HU_CHART=off` 可关回六人桌表）。
  S1H/S2H/S3H 三棵树就是用这套范围解的，所以翻前翻后是同一个博弈。

### 3.2 推弃 Nash 表（自算）—— `src/gto/preflop/data/pushfold-nash.ts`

- 4 张表：SB 全下、BB 跟 SB 全下、BTN 三人全下、BB 跟 BTN 全下
- 每张 6 个深度：**5 / 8 / 10 / 12 / 15 / 20 bb**
- 方法：定种子蒙特卡洛翻前权益（每对 8000 样本，±0.6% 噪声）+ 阻尼虚拟对局 400 轮，
  卡牌占用按手牌类型精确计数
- 重算：`ts-node --transpile-only scripts/generate-pushfold-nash.ts`
- 信任标签 `solved`

### 3.3 六人桌图表 —— `src/gto/preflop/data/greenline.ts`（**第三方，不是我们跑的**）

GreenCharts2024（Greenline Poker）经 `AHTOOOXA/poker-charts`（MIT）提取，机器搬运。
许可与署名见 `src/gto/THIRD_PARTY_NOTICES.md`。**六人桌翻前表的重算（工作计划 3.0）还没做**，
所以六人桌线目前仍然依赖这份第三方数据。

---

## 4. 派生产物

### 4.1 习题池（holdem-notebook 的产物）—— `/Volumes/mxSSD/gto-library/drill-pool/`

- `pool.jsonl.gz`：**3051 道题**，S1H 708 / S2H 1246 / S3H 1097
- 按街：flop 1429、turn 1622；按角色：oop 1848、ip 1203
- EV 来源：sidecar-root 1316（求解器写在 `.json` 里的精确 EV，零成本）、
  river-resolve 1735（重解河牌子博弈算的），两者都是 `approx: false`
- `ev-cache/`：441 个整树 `.ev` + 4074 个单节点 `.evn`，1.2 GB
- 机时：AutoDL 单机 8.5 h 计费，其中约 3.1 h 在算
- **缺口**：S1H 只到目标的 39%（708 / 1800），卡在本地上行带宽 1.44 MB/s（一个 S1H 面
  压完 9.5 MB，只传了 161 个面）和 S1H 逐动作 EV 比文档贵一个量级（一个转牌节点 88 核秒）。
  `facing-raise` 这一档为空。

### 4.2 蒸馏策略网络

| 产物 | 状态 | 位置 | 质量 |
|---|---|---|---|
| 现役兜底网络 | **已上线** | `src/gto/postflop/model.ts`（0.93 MB，base64 float32 MLP） | 留出动作命中 0.8448；EV 损失实测转牌 0.7–2.27%、翻牌 1.4–1.9% 底池 |
| 重蒸馏试点 | **未上线** | `docs/gto-research-data/distill-pilot-model.json` | 7 个训练面，留出面 EV 损失 1.04–1.25%，未达 0.5% 目标 |
| 流水线 | 跑通 | `scripts/gto-distill/`（build_dataset.py / train.py / encode.ts / eval.js） | 等全库数据重训 |

### 4.3 河牌实时重解（是代码不是数据，但直接决定库的可用街）

`src/server/gto-library/river-resolver.ts` + 随仓库带的 `solver-wasm/`。库只到转牌，
河牌用库的转牌节点权重现场建树重解，实测 200–330 ms。

---

## 5. 研究测量数据 —— `docs/gto-research-data/`（26 份，67 MB）

| 文件 | 量的是什么 | 结论 |
|---|---|---|
| `spr-lib.json` | S1 转牌 25 节点 × 筹码 ×0.55…×1.25 | EV 损失 ≤0.07% 均值 / 0.31% 最差 → ±10% 的 SPR 闸门没必要 |
| `spr-s23.json` + `.log` | S2/S3 同法 | S2 安全区 ×0.7–1.25；S3 任何偏离都亏 0.2–0.35% |
| `flop-borrow-scores.txt` | 代表面能否替成员面（4 对，双向 32 个节点） | **不能**：根节点 ≤0.10%，但过牌后 0.13–1.27%、面对 c-bet **0.52–10.92%** → 必须解满 1755 面 |
| `flop-coldcall3bet-borrow-scores.txt` | 冷跟 3-bet 池借 S2（双向 24 个节点） | **不能**：根节点最高 4.03%、面对 c-bet 最高 4.95% → S2CC 必须自己解 |
| `range-vs-library.out` | 引擎自己跟踪的对手范围 vs 库的真实范围（23 个局面） | 范围构成总变差 66.4%，对范围权益低估 **17.3pp**，43% 的局面多弃牌 → 这是兜底引擎过度弃牌的根因 |
| `net-score-v0/v2/v5.json`、`net-score.json` | 蒸馏网络逐节点 EV 损失 | 见 §4.2 |
| `net-vs-library.out` | 网络与库的动作分布对比（按局面类型分组） | 无人下注时 argmax 100% 一致；面对 33% 下注只有 52.4%，网络多弃 30.3pp |
| `latency.json`、`river-latency.json` | 求解延迟 | 转牌重解 7–42 s（不可行）；河牌 wasm 40–200 ms（可行） |
| `coverage-*.out`（4 份） | 陪练桌接管率 | 修正定时器后 31%，含河牌重解 |
| `duplicate-match-600.out` | 镜像配对 600 对 | 库 vs 兜底 **+83 bb/100**，CI [+8, +158] |
| `preflop-line-histogram-300h.txt` | 不支持的翻前线分布 | 盲对盲 36% / 3-bet 有位置 27% / 冷跟挤压 22% → 决定了 S1P/S2P/S2CC 的顺序 |
| `hu-preflop-equity.json` | 单挑翻前权益表 | hu100 不动点法的输入 |
| `flop-score-old/new.json`、`7c6c5c_S1_root_thin_scores.json` | 翻牌层评分 | 见研究文档 §3 |

---

## 6. 数据放在哪（含重复副本）

| 位置 | 内容 | 文件数 | 体积 | 说明 |
|---|---|---|---|---|
| `/Volumes/mxSSD/gto-library/v1/` | **权威副本**，9 条线全量 | 31,590 | **118 GB** | 明文 `.gtof` + `.json` |
| `/Volumes/mxSSD/gto-library/v1-gz/` | S1/S2/S3 的 gz 版 | 5,265 | 13 GB | 上传线上用 |
| `/Volumes/mxSSD/gto-library/s2s3/` | S2/S3 旧副本 | 7,020 | 3.3 GB | 可删 |
| `/Volumes/mxSSD/gto-library/out/` | 求解临时输出 | 241 | 209 MB | 可删 |
| `/Volumes/mxSSD/gto-library/drill-pool/` | 习题池 + EV 缓存 | 3 | 1.2 GB | 见 §4.1 |
| `~/workspace/gto-library-hu/` | 六条新线的中转副本 | 21,060 | **77 GB** | 与 v1 重复：文件名逐一对应、0 个空占位文件、随机抽 10 个 `.gtof` 逐字节相同。删之前再跑一次 `rsync -nc` 全量核对 |
| `gto-trainer/pipeline/out*`（5 个目录） | 研究期的零散解（SPR 扫描、菜单 A/B、hu 探针、六人桌冒烟） | — | 13 MB | §5 的结论就是从这些跑出来的 |
| **线上** `ecs-ark:/opt/gto-library/v1` | **只有 S1/S2/S3** | 10,530 | 13 GB | `.gtof.gz` + `.json`，`gto-library.service` 提供 HTTP 查询 |

线上磁盘只剩 17 GB（59 GB 盘用了 40 GB）。**六条新线明文 78 GB**，按旧三条的压缩比
（40 GB → 13 GB，约 0.33）压完约 **25 GB，放不下**；只传 H 组三条（52 GB → 约 17 GB）
也刚好卡在盘沿。要上线得先扩盘，或者只挑最急的 S1H。

线上服务：`serve.py` + Caddy → `gto.jizuobiao.xyz`，HMAC 鉴权（`X-Gto-Ts` / `X-Gto-Sig`），
20 QPS 限流。仓库里的 `serve.py` 已经能服务九条线（commit `9ea4af2`），**但库文件还没传**。

---

## 7. 已知缺口

| 缺口 | 现状 | 影响 |
|---|---|---|
| **河牌不在库里** | 导出深度是 turn，河牌节点占全树约 98%，存下来是 TB 级 | 靠实时重解顶，已实现（200–330 ms），Worker 上还是回落 |
| **S4（跛入池）没解** | 参考图表没有 limp 范围，`SB_LIMP_SEED` 只是启发式种子 | 真人跛入时走兜底；评估结论是「跛入数学上成立」，重启从 `LIBRARY_V1.md` §7 接 |
| **S3P（4-bet 方无位置）没解** | 范围为空，未定义 | 占不支持线的 1% |
| **六人桌翻前表没重算** | 仍用 vendored GreenCharts | 许可来源问题 + 到达范围不自洽（工作计划 3.0） |
| **新六条线的 SPR 容差没量** | 暂借同构旧树的带宽（S1 [0.55,1.25]、S2 [0.7,1.25]、S3 [0.9,1.1]） | 闸门可能过松或过紧，未量化 |
| **线上库只有旧三条** | 六条新线未上传，压完 25 GB > 剩余 17 GB | 生产环境拿不到 H/P/CC 的解 |
| **习题池 S1H 广度 39%** | 只传了 161 个面，整树一棵没跑 | `facing-raise` 档为空；补法是继续传面（零计算） |
| **多人底池永远没有** | GTO 无定义 | 约 6.5% 的决策永远走兜底，标 `approximate` |

---

## 8. 怎么查这些数据

规范翻牌面清单（库的键集）：`gto-trainer/pipeline/flops-all-1755.txt`
（1755 行 + 一行注释，与 `cluster-map.json` 的键集一致）。

```bash
# 单个解（本机，直连 U 盘）
python3 ~/workspace/gto-trainer/pipeline/scripts/bot.py \
  --flop 3c2c2d --scenario S1H --hand 8h7h --history ""

# 完整性校验 / 沿路径查策略
python3 ~/workspace/gto-trainer/pipeline/scripts/gtof.py /Volumes/mxSSD/gto-library/v1/3c2c2d_S1H.gtof
python3 ~/workspace/gto-trainer/pipeline/scripts/gtof.py <文件> --walk "Check,Bet(33)"

# 本仓库的边车（做花色置换 + LRU 缓存）
python3 src/server/gto-library/sidecar.py --lib /Volumes/mxSSD/gto-library/v1

# HTTP 服务（线上同一份代码）
GTO_LIBRARY_SECRET=... python3 src/server/gto-library/serve.py --lib /Volumes/mxSSD/gto-library/v1 --port 5310
```
