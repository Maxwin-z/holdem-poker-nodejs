# V1 策略库接入说明

分支 `claude/gto-library-v1`。机器人在**命中已解剧本**时用预计算 GTO 策略，其余回落原启发式引擎。

## 跑起来

库在外置盘上，默认路径 `/Volumes/mxSSD/gto-library/v1`。插上盘，正常启动服务即可：

```bash
npm run watch-server
```

启动日志会打印 `[gto-library] bots now query the V1 library at ...`。盘没插时打印一行警告，
机器人继续用原引擎，服务不受影响。

三个环境变量：

| 变量 | 默认 | 用途 |
|---|---|---|
| `GTO_LIBRARY_DIR` | `/Volumes/mxSSD/gto-library/v1` | 库路径 |
| `GTO_PIPELINE_SCRIPTS` | `~/workspace/gto-trainer/pipeline/scripts` | 复用 `bot.py` 读取器 |
| `GTO_LIBRARY_ENABLED` | `1` | 设 `0` 强制走原引擎 |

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

接入点只有一个：`Room.performBotAction` 里的 `getBotStrategyProvider().decide()`，本来就是 async。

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

## 覆盖边界

闸门放行需要同时满足：

- 桌上**恰好两个座位**（真单挑）
- 翻牌或转牌（河牌不在库内）
- 翻前线是 S1/S2/S3 之一（开池 2–3bb、3bet 8–12bb、4bet 18–26bb）
- 翻牌时底池与有效筹码在剧本配置的 ±20% / ±15% 内

**六人桌盲对盲不适用，且不能靠对调座位借用。** 六人桌的庄家是第三个座位，
所以盲对盲时小盲翻后**先**行动；而库解的是单挑，庄家就是小盲，翻后**后**行动。
两者位置正好相反。树是按位置绑定范围的 —— OOP 节点存的是跟注方（BB）的 651 个组合，
六人桌盲对盲的 OOP 座位拿的却是开池方的范围，树里根本没有这个玩家。
对调座位会把跟注方的策略安到开池方头上，属于和上面第 1 条同一类的静默错误。

## 顺带修的引擎缺陷

两人桌的小盲就是庄家：翻前先说话，翻后**最后**说话。引擎原来在所有桌型上都让
`sortedUsers[0]`（小盲）翻后先动 —— 六人桌对，两人桌错。启发式建议里的
`heroInPosition` 有同一处错误。两处原本一起错所以自洽，改一处会让引擎和建议对不上，
因此在 `fix: 两人桌翻后由大盲先行动` 里一并改，可单独回滚。

## 验证

```bash
npm run sim:gto-library 60     # 机器人对局 + 覆盖率统计
npm run test:gto-library       # 单元 + 边车 + 复盘回环
```

结果见 `docs/GTO_LIBRARY_REPORT.md`。
