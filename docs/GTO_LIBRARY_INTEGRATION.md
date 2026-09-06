# V1 策略库接入说明

分支 `claude/gto-library-v1`。机器人在**命中已解剧本**时用预计算 GTO 策略，其余回落原启发式引擎。

## 跑起来

库在外置盘上，默认路径 `/Volumes/mxSSD/gto-library/v1`。插上盘，正常启动服务即可：

```bash
npm run watch-server
```

启动日志会打印 `[gto-library] bots now query the V1 library at ...`。盘没插时打印一行警告，
机器人继续用原引擎，服务不受影响。

### 盘没插的时候：查线上库

盘不在手边（或者根本不在这台机器上）时，node api 可以查线上那台跑着 `serve.py`
的服务 —— 和生产查的是同一个库，所以本地看到的命中/未命中与线上一致。把两个变量
写进 `.dev.vars`（已 gitignore，`wrangler dev` 本来就读它，`dev.sh` 现在也会 source）：

```bash
cp .dev.vars.example .dev.vars   # 然后填 GTO_LIBRARY_SECRET
./dev.sh
```

启动日志变成 `[gto-library] volume not mounted at ...; falling back to HTTP` +
`[gto-library] GTO bots now query https://...`。**优先级是盘 > HTTP**：盘挂着时
这两个变量被忽略，走本地边车（无网络、无限流）。

环境变量：

| 变量 | 默认 | 用途 |
|---|---|---|
| `GTO_LIBRARY_DIR` | `/Volumes/mxSSD/gto-library/v1` | 库路径 |
| `GTO_LIBRARY_URL` | 无 | 盘没挂时改查这个 HTTP 服务 |
| `GTO_LIBRARY_SECRET` | 无 | HTTP 请求签名密钥（与线上 Cloudflare secret 同一个） |
| `GTO_QUERY_TIMEOUT_MS` | `3000` | 单次查询超时，两种传输都用 |
| `GTO_PIPELINE_SCRIPTS` | `~/workspace/gto-trainer/pipeline/scripts` | 复用 `bot.py` 读取器 |
| `GTO_LIBRARY_ENABLED` | `1` | 设 `0` 强制走原引擎 |
| `GTO_ALLOW_POSITIONAL_BORROW` | `1`（默认开） | 设 `0` 关掉非两人桌的同形底池借用 |

## 结构

```
src/server/gto-library/
  sidecar.py     常驻 Python 进程：牌面归一 + 花色置换 + LRU 树缓存
  client.ts      进程管理、逐行 JSON、超时、熔断
  scenario.ts    闸门：判定当前局面是否属于 S1/S2/S3，并构造查询
  provider.ts    BotStrategyProvider 实现；未命中即回落
  telemetry.ts   命中/未命中计数，未命中都带原因
```

边车除 `query` 外还有 `combos` —— 按**真实花色**返回某牌面某剧本的到达范围
（TS 侧 `client.combos(flop, scenario)`）。按范围发牌要用它，见报告 §7.2。

接入点有两个，都是 async：

- **机器人**：`Room.performBotAction` → `getBotStrategyProvider(engine).decide()`
- **人类的建议**：`Room.publishGtoAdvice` → `provider.adviceFor()`（未命中即回落启发式）

第二个是后补的。原来只有机器人查库，同一个牌面、同一副范围，机器人拿到的是解、
**坐在旁边的人拿到的是启发式估计** —— 而复盘是拿「当时发布的建议」去评判人的决策的，
所以那条链路上人类的手牌永远不可能标成 `trust=solved`。`gto-library-replay.test.ts`
里两条用例分别钉住机器人侧和人类侧。

## 三个必须知道的坑

**1. 花色置换要和牌面一起做。** 库里只有 1755 个规范形牌面，真实牌面先归一，
而归一本身是一个花色置换 —— 手牌和转牌必须过同一个置换。不做的话：

| 查询 | 返回 |
|---|---|
| `KhQh4h` + `Ah2h`（坚果同花听牌），正确置换后 | Check 85% / Bet33 2% / Bet75 13% |
| 直接拿 `Ah2h` 查规范面 `KcQc4c` | Check 100% |

两边都不报错。这是静默错误，不是崩溃 —— 所以 `gto-library.test.ts` 里钉了一条回归。

**2. 动作标签里的数字是求解器筹码，不是底池百分比。** 20 筹码 = 1bb。
S1 的 `Bet(33)` 恰好是三分之一池，纯粹因为 S1 底池是 100 筹码；
S2 是 `Bet(132)`、S3 是 `Bet(290)`。按百分比理解在 S2/S3 上会全错。

**3. 只有真正的两人桌适用。** 见下。

## 河牌：实时重解（2026-09-02）

库只导出到转牌。翻牌/转牌闸门放行的线走到河牌时，`provider.ts` 不再回落，而是：

1. 向库要该转牌终点的**到达范围**（`weights` 操作，附带花色置换 `perm`）；
2. 把转牌、河牌和英雄手牌过同一个置换，用**真实**底池与后手（20 筹码 = 1bb）建河牌子博弈，
   菜单是库的河牌菜单（75%/150% + 加注 + 全下）再加上对手在河牌**实际**下过的尺寸；
3. 用 `solver-wasm/`（ucsandman/postflop，MIT）解到 0.5% 底池——M1 Max 上 40–200ms；
4. 沿河牌已发生的动作走到当前节点，取英雄手牌的混合策略，标签 `Bet(N)`/`Raise(N)`/`AllIn(N)`
   直接过 `toBotChoice`（`potScale = 1`）。

`source` 变成 `gto-library-v1:S1:river`，`dataSource` 多一段 `+ river re-solve`，`trust` 仍是
`solved`。真人的手牌不在到达范围里时（机器人不会发生），以 0.001 权重加进范围再解——得到的是
对对手均衡的最优回应，标 `solved-approx` 并在 limitations 里说明。遥测新增
`riverResolvedHits` / `riverEpsilonHands` / `riverSolveMs` 和两个拒绝原因
`river-reach-unavailable` / `river-resolve-failed`。

只在 Node 上生效（wasm 用 `fs` 读二进制），`GTO_RIVER_RESOLVE=0` 关闭；Cloudflare Worker
仍回落到兜底引擎。`npm run test:gto-library` 里有 10 条用例钉住花色置换、树内导航和范围外手牌。

## 覆盖边界

闸门放行需要同时满足：

- 桌上**恰好两个座位**（真单挑）
- 翻牌、转牌，或河牌（河牌由上面的实时重解给出）
- 翻前线是 S1/S2/S3 之一（开池 2–4bb、3bet 8–12bb、4bet 18–26bb）
- 翻牌时的 **SPR** 落在剧本解算值的带宽内：S1 为 **[0.55×, 1.25×]**，S2 为
  **[0.7×, 1.25×]**，S3 仍是 ±10%（2026-09-01 实测，见 `docs/GTO_RESEARCH_2026-09.md`
  §3.4–3.5：S1 区间内用错 SPR 的 EV 损失 ≤0.07% 底池、均在求解噪声内；S2 在 0.55×
  已超 0.5%；S3 面对下注在任何偏离下都有节点超标）。于是 3bb 开池、4bb 开池、带一个
  弃牌者死钱的底池都从 S1 服务，尺寸按底池比例缩放
- 后手 bb 深度 ±15% 的检查**只保留在给真人的建议路径**（`adviceFor`）——它守的是
  「树里的翻前范围就是走到翻牌的范围」这个假设，机器人只用一张 100bb 翻前表所以任何
  深度都成立，真人座位不成立。机器人决策只看 SPR 带

测量用开关：`GTO_SPR_TOLERANCE=0.45`（对称覆盖所有剧本）、`GTO_STACK_TOLERANCE=0.5`。

判据是**角色**不是座位。每棵树把下注角色绑在位置上：

| 剧本 | 无位置（翻后先动）的是 | 有位置的是 |
|---|---|---|
| S1 | 跟注方 | 开池方 |
| S2 | 3-bet 方 | 开池/跟注方 |
| S3 | 跟注方 | 4-bet 方 |

所以六人桌 `BB vs BTN`（开池方有位置）与 S1 同形；`SB vs BB` 盲对盲**永远不同形**
—— 那里开池方翻后先动，树里根本没有「无位置的开池方」这个玩家。硬对调座位会把
跟注方的策略安到开池方头上，属于和上面第 1 条同一类的静默错误。

### 六人桌借用模式

非两人桌的同形底池默认放行（`GTO_ALLOW_POSITIONAL_BORROW=0` 关掉）。
位置和底池类型仍严格匹配，只有**范围**是近似的（单挑按钮开池远宽于六人桌按钮），
命中时 `source` 标 `:approx`，`trust` 标 `solved-approx`，复盘里标「范围不同，策略为近似」。

**默认从关改成开，是因为这个近似后来被量出来了，不再是「不知道多大」**：

- 重复对局 9000 对 `BTN 开池 / BB 跟注`：借用解在它接管的底池里 **+25.7 bb/100**
  （CI [+4.8, +46.7]），无位置的那一侧 +48.4
- 范围重合度（`gto-library-range-overlap.ts`）：IP 87.6% / OOP 87.4%，
  即 **76.6%** 的这类底池两侧手牌都落在库的范围内

代价仍然在：范围是别的局面的。所以标签一条都没松 —— 借用来的解永远不叫 `solved`。

用 `gto-library-6max-audit.ts` 量过这条路能拿到多少：

```
六人桌 200 手（当前机器人的翻前倾向下）
  翻前就结束              134 (67.0%)   ← 库完全不参与
  多人翻牌（3+ 人）           8 ( 4.0%)   ← 永久不可用
  单挑翻牌                 58 (29.0%)
    ├ 与库同形             43 (74.1%)
    └ 位置对调             15 (25.9%)   ← 其中盲对盲 7 手，全部对调
  同形且底池筹码也在容差内     19 (32.8%)
```

**这三个比例取决于机器人的翻前倾向，不是六人桌的固有属性** —— 真人跛入和打多人底池
的频率高得多，多人翻牌那一栏会明显变大。

### 固定深度（陪练桌）

房间开关 `room.fixedDepth`（机器人管理面板里的「固定深度（陪练）」，
`ActionType.SET_FIXED_DEPTH`）。开启后每手结算完把所有人的筹码重置回买入深度，
下一手从同一个深度开牌。

**这个开关直接决定库用不用得上**，不是体验偏好：树是在固定深度上解的
（S1 = 5bb 底池 / 97.5bb 后手），SPR 闸门只放行 ±10%，而现金桌打法下赢家越叠越高、
输家补码，几手之内就漂出覆盖范围。六人桌 200 手实测：

| 打法 | 翻后决策点 | 库服务 | 翻后接管率 |
|---|---|---|---|
| 现金桌（筹码累计） | 281 | 15 | **5.3%** |
| 陪练桌（每手重置） | 333 | 120 | **36.0%** |

现金桌那一列里 `stack-out-of-tolerance` 是第二大拒绝原因（77 次）；陪练桌上它**整条消失**。

重置走的是 `nextBuyIn` 那条既有记账（`buyIn` 同步调整），不是直接写 `stack` ——
否则每手开局的「筹码 vs 买入」平账检查会立刻拒绝发牌。顺带的效果是被打光的玩家
不会被罚下：那条判定只把「没有待生效带入」的玩家标成休息。

## 顺带修的引擎缺陷

两人桌的小盲就是庄家：翻前先说话，翻后**最后**说话。引擎原来在所有桌型上都让
`sortedUsers[0]`（小盲）翻后先动 —— 六人桌对，两人桌错。启发式建议里的
`heroInPosition` 有同一处错误。两处原本一起错所以自洽，改一处会让引擎和建议对不上，
因此在 `fix: 两人桌翻后由大盲先行动` 里一并改，可单独回滚。

## 验证

```bash
npm run sim:gto-library 60       # 机器人对局 + 覆盖率统计
npm run test:gto-library         # 单元 + 边车 + 复盘回环（含人类建议那条）
npm run sim:gto-coverage 200     # 六人桌接管率：现金桌 vs 陪练桌
```

结果见 `docs/GTO_LIBRARY_REPORT.md`。
