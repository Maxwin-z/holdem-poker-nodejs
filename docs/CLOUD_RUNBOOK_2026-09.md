# 云端跑批手册：翻前线覆盖（阶段 3）

租到机器后照着跑。目标：给库补上六人桌最常见的四条翻前线，每条 1755 个面全解，
和现有 S1/S2/S3 同一格式（`.gtof` + `.json`），解完直接进现有查表服务。

依据：`docs/GTO_RESEARCH_2026-09.md` §3.9（成本模型）、§7.1（线型直方图）；
流水线细节见 `~/workspace/gto-trainer/docs/CLOUD_COMPUTE_SPEC.md`（实测数字全在那里）。

## 0. 要解什么，按顺序

| 顺序 | 剧本 | 翻前线 | 底池 / 后手 | 覆盖的未支持线 | 树规模（相对 S1） | 预估机时 |
|---|---|---|---|---|---|---|
| 1 | **S1P** 开池方无位置 | SB 开 3bb，BB 跟 | 6bb / 97bb | 36% | ≈ S1（SPR 16，范围 90/33 类） | ≈ S1 的 0.6–0.8× ≈ 250–300 机时 |
| 2 | **S2P** 3-bet 方有位置 | CO 开 2.5bb，BTN 3-bet 8bb，CO 跟 | 17.5bb / 92bb | 27% | ≈ S2（SPR 5.3） | ≈ 30 机时 |
| 3 | **S2CC** OOP 3-bet、IP 冷跟 | BTN 开，SB 3-bet 10bb，BB 冷跟，BTN 弃 | 22.5bb / 90bb | 22% | < S2（IP 只有 13 类） | ≈ 15 机时 |
| 4 | **S4** 跛入池 | SB 跛入，BB 过牌 | 2bb / 99bb | 真人专属线 | 1.9× S1，单解 33GB（M0 实测） | 需 64GB+ 内存的机器 |
| 5 | **S3P** 4-bet 方无位置 | CO 开，BTN 3-bet，CO 4-bet 22bb，BTN 跟 | 45.5bb / 78bb | 1% | ≈ S3（几秒一面） | ≈ 1 机时 |

机时按 M1 Max 8 线程口径（S1 全量实测 371 机时）；云机核速是本机性能核的 0.4–0.65×，
先租 1 小时跑 `pipeline/bench` 实测再定租期（CLOUD_COMPUTE_SPEC §8）。

范围在 `docs/cloud/scenarios-6max.json`（由 `scripts/cloud/gen-scenarios.ts` 从现网翻前表生成）。
**两条线的范围还没有来源**：S4 的跛入范围（表里没有跛入）和 S3P 的 BTN 跟 4-bet 范围（表里没有）。
它们等 3.0（重算翻前表）之后再生成，或者按 LIBRARY_V1 §7 的不动点法迭代。

## 1. 先做 3.0：重算翻前表

**单挑 100bb 已经用自己的求解器算出来了**（研究文档 §7.5，`scripts/gto-research/hu-preflop.py`，两台 32 核云机每轮约 50 分钟）。
产物 `docs/gto-research-data/hu-preflop/hu100-scenarios.json` 就是流水线的剧本文件：S1H / S2H / S3H 三条线、
带混合频率的到达范围、与现库相同的菜单。重解命令与 §3 相同，把 `scenarios-6max.json` 换成它、剧本 id 换成 S1H：

```bash
SCENARIO_FILE=$PWD/hu100-scenarios.json SHARD_TOTAL=14 SHARD_BASE=0 OUT=/data/out bash scripts/cloud-run.sh . S1H
```

解完后 S1/S2/S3 的范围和机器人的单挑翻前打法一致，机器人翻后不再落回模型（`hu100-charts.json` 是桌上图表格式，
换表是产品决定）。要更准的范围：`hu-preflop.py --flops 40 --rounds 4`，两台机器约 4 小时。

**2026-09-05 结果**：六条线全部解完并验收，产物在 U 盘 `/Volumes/mxSSD/gto-library/v1/`（与现库同目录）：

| 线 | 面数 | 可利用度中位 / 最大 | 单面耗时中位（10 线程） | 说明 |
|---|---|---|---|---|
| S1H 单挑单加注池 | 1755 | 0.45% / 0.50% | 20 分钟（最大 104） | 每解 12–20GB，60GB 容器只能 3 路，A 高彩虹面 4 路会 OOM |
| S2H 单挑 3-bet 池 | 1755 | 0.38% / 0.50% | 0.9 分钟 | |
| S3H 单挑 4-bet 池 | 1755 | 0.32% / 0.50% | 0.1 分钟 | |
| S1P 六人桌开池方无位置 | 1755 | 0.45% / 0.50% | 8.2 分钟（最大 34） | 单文件 11MB，共 20GB |
| S2P 六人桌 3-bet 方有位置 | 1755 | 0.39% / 0.50% | 0.5 分钟 | |
| S2CC 六人桌 OOP 3-bet、IP 冷跟 | 1755 | 0.39% / 0.50% | 0.4 分钟 | |

EV 守恒全部通过，抽样 gtof 结构校验全部通过。机时：最多 8 台 AutoDL 32 核 / 60GB 容器，2026-09-02 至 09-05 约 3 天。
多机协作方式见 `scripts/cloud/hu/`：
- 每台机器按**不同的起点偏移**解同一张 1755 面的表（`s1h-launch.sh <偏移>`：A 0、B 0.5、新机 0.25 / 0.75 …），
  本机 `relay3.sh` 每 3 分钟收集各机已解的面，在其他机器上放零字节占位文件，runner 逐项按「产物存在」跳过，
  各机在中途会合；真实产物按 0.5–1 MB/s 慢慢拉回本机，再由 `usb-sync.sh` 每 5 分钟同步到 U 盘。
- **加机器**：用户先 `ssh-copy-id -i ~/.ssh/autodl_ed25519.pub -p <port> root@<host>`（密码由用户输），
  然后 `bash scripts/cloud/hu/add-machine.sh <port> <host> <偏移>`：同步源码、装依赖、编译、启动，并把机器追加进
  `docs/gto-research-data/hu-preflop/machines.txt`，中继下一轮自动纳入。
- 云机 ssh 会先打一段欢迎横幅，脚本里解析输出要过滤；脚本内的 ssh 必须带 `-n`，否则读走脚本 stdin 挂住；
  `pkill -f` 的模式不能出现在发起它的 ssh 命令行里（会杀掉自己），所以停止/启动都走机器上的脚本文件。
- **接力**：每台机器上跑着 `next-batch.sh`，等本机 S1H 的 worker 退出后按 S2CC → S2P → S1P 依次解六人桌新线
  （`scenarios-6max.json`；S3P/S4 范围未定义会被跳过），不依赖本机会话。本机同时跑着 S1H/S2CC/S2P/S1P 四个
  `relay3.sh` 实例做跨机标记和回传，`usb-sync.sh` 把这几条线一并同步到 U 盘。本机会话重启后要重新拉起这几个循环
  （脚本都在 `scripts/cloud/hu/`，日志在 `~/workspace/gto-library-hu/.logs/`）。

**六人桌表**仍待算。现网翻前表是 GreenCharts2024 转抄，许可来源未查，而且 LIBRARY_V1 §7 实证它有 11 个手牌类型该跛入却弃牌。
六人桌位置多、树大，不动点法要每个位置对每个位置各解三棵树，先用下面的 MCCFR 出初版更省：

```bash
git clone https://github.com/exinori/DCFR-SOLVER && cd DCFR-SOLVER && cargo build --release
./target/release/dcfr-solver preflop --iterations 100000000 --output blueprint.bin   # 6-max ES-MCCFR，README 报 2.2M 信息集 14 分钟
```

导出各位置各线的到达范围（RFI / 面对开池 / 面对 3-bet / 面对 4-bet / 跛入），替换 `src/gto/preflop/data` 后重跑
`scripts/cloud/gen-scenarios.ts`。验收：机器人翻前频率审计（`sim/` 类脚本）+ 与旧表的差异报告；
S1/S2/S3 的库范围不动（范围借用已量过便宜，§3.9），新树用新表。

## 2. 机器与拓扑

来自 CLOUD_COMPUTE_SPEC §3.3/§8 的硬约束：每个 S1 规模的解峰值内存 ≤ 17GB，并发数 = (内存 − 6GB) ÷ 17GB，
每解 4 线程效率最好（8 线程只有 62%）。理想配比 **4.25 GB/核**。

| 剧本 | 推荐 | 说明 |
|---|---|---|
| S1P | 64 核 / 256GB × 1 台，或 32 核 / 128GB × 2 台 | 14 并发 × 4 线程；S1 实测 AutoDL 32 核 60GB 只能 3 并发，12 天 |
| S2P / S2CC / S3P | 任意 16 核 / 32GB | 内存无压力，可塞进 S1P 的空隙 |
| S4 | 64GB+ 内存/解 | 单解 33GB，先跑 M0 规模（10 面）看耗时再决定 |

GPU 路线（solver-gpu）还没修好，不要租 GPU 机（CLOUD_COMPUTE_SPEC §9）。

## 3. 一台机器上的步骤

```bash
# 1) 取仓库（私有：先配 ssh key），AGPL 求解器由 setup-vendor.sh 拉到 vendor/，只离线用，不对外服务
git clone <gto-trainer 仓库> ~/gto-trainer && cd ~/gto-trainer && git checkout claude/m3-resolve   # --scenario-file 在这个分支（提交 935f85e）
cd pipeline
bash setup-vendor.sh            # 固定到 postflop-solver@9d1509f + 本地补丁
cargo build --release           # 国内机房走镜像：MIRROR=cn，见 cloud-run.sh 头部注释

# 2) 把剧本文件放进去（本仓库 docs/cloud/scenarios-6max.json），确认 ranges 解析
./target/release/gto-pipeline scenarios --scenario-file scenarios-6max.json

# 3) 冒烟：一个面一条线，带树导出，看耗时/内存/可利用度；再用查表层读一次，证明产物可用
#    （本机已跑通 7c6c5c × S2CC：8 秒收敛到 0.319%，.gtof 1.97MB，gtof.py 校验全过，bot.py 能查）
./target/release/gto-pipeline solve --scenario-file scenarios-6max.json --flop 7c6c5c --scenario S1P --out out-smoke --emit-tree turn
python3 scripts/gtof.py out-smoke/7c6c5c_S1P.gtof
python3 scripts/bot.py --lib out-smoke --flop 7c6c5c --scenario S1P --hand AhKh --history ""

# 4) 分片跑批（幂等、可续跑、看门狗）。SCENARIO_FILE 会进指纹、manifest 和每个分片，
#    产物不会和内置剧本混库；cloud-run.sh 自己生成 manifest，不用手工 gen-manifest
SCENARIO_FILE=$PWD/scenarios-6max.json SHARD_TOTAL=14 SHARD_BASE=0 OUT=/data/out \
    bash scripts/cloud-run.sh . S1P      # 每台认领自己的分片；看门狗预算用 SLOW_FACTOR 放大
```

`cloud-run.sh` 会自动按内存定并发、setsid 脱离终端、边跑边 rsync（`SHIP_TO`）。多机共用一个网盘时分片互斥。
超时预算在 `runner.py` 的 DEFAULT_TIMEOUTS 里已经有 S1P/S2P/S2CC/S3P/S4 的条目。

## 4. 验收（每条线，解完立刻做）

1. **可利用度**：全部面 ≤ 0.5% 底池，无「跑到迭代上限交货」；`scripts/gtof.py <file>` 校验每个文件。
2. **独立对拍**：抽 10 个面用本仓库的 MIT 求解器解转牌节点（`scripts/gto-research/spr23.js` 同法），
   聚合频率偏差 ≤ 5pp、EV 损失 ≤ 0.5% 底池（S1 对拍是 1pp / 0.15%）。
3. **SPR 容差**：每条线各 6 面 × 5 倍率转牌扫描（`spr.js` / `spr23.js`），得到该线的带宽；不许套用 S1 的。
4. **范围借用**：S1P 只解了 SB/BB 的范围，UTG 开 BTN 跟等要借用；用 `flop-score.js` 在 3 个面上量一次
   （§3.9 的 D 法），成对面若超 0.5% 就标 approx。

## 5. 接回产品（本机，每条线约 1 天）

**2026-09-05 已做**（提交 `9ea4af2`）：六套树在 U 盘库目录；边车按文件名发现剧本，不用改；`scenario.ts` 改成
按可用性匹配（分类器给出候选树，取库里有的第一个：单挑桌 S1H/S2H/S3H 优先、老树兜底；六人桌盲对盲 → S1P，
有位置 3-bet → S2P，冷跟挤压 → S2CC；老树在六人桌只做借用并标 approx）；查表层容忍缺失的剧本，线上 HTTP 库
（只有 S1–S3）行为不变；单挑桌翻前表换成 `src/gto/preflop/data/hu100.ts`（`GTO_HU_CHART=off` 关）。
**未做**：新树的 SPR 容差扫描（现在暂借同构树的带）；把新树上传到线上库（另一个会话的说明：旧 `serve.py`
不能替换，要并排部署）。

1. `.gtof` + `.json` 拷到库目录（`/Volumes/mxSSD/gto-library/v1/` 或线上 serve.py 的目录）；
   `sidecar.py` 按 `*_<id>.gtof` 自动发现剧本，meta 从树文件里读，不需要登记。
2. `src/server/gto-library/scenario.ts`：`ScenarioId` 加新 id；`classifyPreflop` 加角色识别
   （S1P：OOP 单次加注、IP 跟；S2P：OOP 开、IP 3-bet、OOP 跟；S2CC：OOP 在 3-bet 带内单次加注、IP 无前置动作直接跟；
   S4：无加注；S3P：OOP 开、IP 3-bet、OOP 4-bet、IP 跟）；`SPR_BAND` 填第 4 步量出来的带。
3. `gto-library.test.ts` 加每条线的正反用例；`sim:gto-coverage`（用 `scripts/gto-research/coverage-http.ts`，
   `TIMER_SCALE=0.05`）看 `preflop-line-unsupported` 对应线型归零。
4. 河牌重解自动覆盖新线（它只看 `weights` 操作），不用改。

## 6. 顺带的云端任务

- **蒸馏数据集**（阶段 2）：在挂着全库的机器上跑 `scripts/gto-distill/build_dataset.py --gtof-dir <库目录>`，
  导出全部翻牌 + 转牌节点的逐手混合分布（每个剧本几百万样本），再跑 `train.py`；验收用本仓库的 EV 框架。
- **现金桌深度**：S1 在 SPR ≈ 8（3bb 开 + 60bb 后手）和 ≈ 30（150bb）各补一套，用 `--pot-bb/--eff-bb` 覆盖；
  或者产品上只保留每手重置的陪练桌。
