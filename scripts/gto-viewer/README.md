# GTO 速查

本机网页工具：选剧本 → 选公共牌 → 走动作线 → 看那个决策点的完整 GTO 策略。
数据是 U 盘上的离线策略库（9 条翻前线 × 1755 个翻牌面，见
`docs/GTO_DATA_INVENTORY_2026-09.md`），不联网、不打生产服务。

```bash
npm run gto:viewer          # 然后打开 http://127.0.0.1:5312
```

库在别处、或者想换端口：

```bash
python3 scripts/gto-viewer/server.py --lib /path/to/v1 --port 5312
```

`--lib` 默认 `/Volumes/mxSSD/gto-library/v1`（也读环境变量 `GTO_LIBRARY_DIR`），
`--pipeline-scripts` 默认 `~/workspace/gto-trainer/pipeline/scripts`（`bot.py` 的位置）。
两个目录任一不存在就直接报错退出 —— 最常见的原因是外置盘没插。

## 线上（gto.jizuobiao.xyz）

已部署，浏览器直接开：**<https://gto.jizuobiao.xyz/viewer/>**，Basic Auth 用户名 `gto`。

- 服务：`gto-viewer.service`，`/opt/gto-viewer/app/`，只绑 `127.0.0.1:5313`，鉴权在 Caddy 上。
  和旁边两个库服务并排跑、只读同一份库：`:5310` 旧版（codecrab.dev 的 Worker 依赖）、
  `:5311` v2（holdem-notebook）。这次部署一个字都没动它们。
- 读取器用 v2 那份 `gtolib`（`--gtolib /opt/gto-library-v2/app`），因为线上库是
  `.gtof.gz`（明文放不下），它能透明解压。**不需要 HMAC token** —— 那是给查表 API
  (`/q`) 的，速查是直接读库文件，两条路互不相干。
- **线上只有六条线**：S1H/S2H/S3H + S1/S2/S3（30 GB）。六人桌那三条（S1P/S2P/S2CC，
  明文 25 GB / 压缩约 8 GB）没传，页面上会标成「解过，只是没上传到这台机器」。
  盘还剩 17 GB，要传的话上行 1.44 MB/s ≈ 1.5 小时。
- 内存：实测 57 MB（`MemoryMax=350M` 兜底）。这台机器 3.9 GB 无 swap 且跑着
  jizuobiao 生产，所以缓存只留 2 棵树、`Nice=10`。
- 账号：`gto` 给浏览器，`app` 给开发版 App，`app-<版本>`（如 `app-1-0`）给每个上架版本。
  App 的密码在安装包里拆得出来，当作可吊销的密钥用：泄露了就发新版换新账号、删旧账号。
  轮换步骤写在 `deploy/caddy-viewer.snippet` 的注释里。
- 改密码：`caddy hash-password`（从标准输入读，别把明文放命令行），换掉
  `/etc/caddy/sites-enabled/gto-library.caddy` 里 `/viewer` 段的 hash，`systemctl reload caddy`。
- 限流：每个客户端 IP 一个令牌桶（`--rate 2 --burst 40`，见 `deploy/gto-viewer.service`），
  超了回 429。IP 取 Caddy 传来的 `X-Forwarded-For`，只在对端是 127.0.0.1 时才信。
  `--rate 0` 关掉。
- 更新代码：`./deploy/deploy.sh`（scp 应用文件 + 重启，不碰 Caddy 和库）。
  部署产物在 `deploy/`：systemd unit、Caddy 片段。**unit 文件 deploy.sh 不传**，改了要手动
  scp 到 `/etc/systemd/system/` 再 `systemctl daemon-reload`。

## 付费（iOS App「GTO Lookup」）

设计在 gto-trainer 的 `apple/GtoLookup/DESIGN.md` §9。翻后（`/api/node`、`/api/combos`、
`/api/explain`、`/api/reach`、`/api/hand`）和学习（`/api/drill`）要 token；免费每天 3 个新局面
（局面 = 剧本 × 规范翻牌，换花色绕不开；当天开过的局面随便看）、学习到 L2（kp 前缀 `S1H.F`），
Pro 不限。代码在 `billing.py`，测试 `python3 test_billing.py`（不连 Apple；装了
`requirements.txt` 还会多测证书那几项）。

| 接口 | 说明 |
|---|---|
| `POST /api/session` | 入 `{"app_transaction": JWS, "transactions": [JWS, …]}`，用 Apple 官方库验签（正式 / 沙盒按 JWS 里的环境挑）；出 `{ok, token, expires_at, plan, pro_until, product_id, quota: {spots_per_day, spots_left, resets_at, free_kp_prefix}}`，时间都是 Unix 秒。AppTransaction 没给 → 400 `app_transaction_required`，验不过 → 403 `app_transaction_invalid`。某一笔交易不算数（过期、退款、不是 Pro 商品、`appTransactionId` 对不上）只是跳过它，日志里记原因 |
| 查库请求 | 头 `X-Gto-Session: <token>`。没带 / 过期 / 签名不对 → 403 `session_required`（App 重换一次再试）；免费额度满 → 402 `pro_required` + `reason: daily_spots`；学习单元要 Pro → 402 + `reason: learn_level`。免费用户的翻后响应带 `X-Gto-Spots-Left`。查询本身出错（400）不扣额度 |
| `GET /api/scenarios`、页面 | 不要 token |

- token 是服务器自己签的 HMAC-SHA256，内容 `{atid, plan, pro_until, exp}`，`exp = min(24 小时后, pro_until)`，
  验它不查库。订阅到期 / 退款最多晚 24 小时生效（1.0 不接 App Store 服务器通知）。
- 用户身份是 `appTransactionId`（一个 Apple 账号 × 本 App，换设备重装不变）。额度表
  `usage.sqlite`，主键 `(atid, day, spot)`，`day` 按 UTC；每次写入顺手删掉昨天之前的行。
- 浏览器账号 `gto` 不受影响：Caddy 用 `header_up X-Auth-User {http.auth.user.id}` 把认过的用户名
  传过来（只在对端是 127.0.0.1 时才信），在豁免名单里就不查 token。开发版的 `app` 也走 token。
- **没设 `GTO_SESSION_SECRET` 就是付费关**：不查 token，`/api/session` 回 404，App 当旧服务端处理。
  本机 `npm run gto:viewer` 默认就是这样，不用装依赖。线上 unit 带 `--require-billing`，没密钥不启动。

环境变量（线上写在 `/opt/gto-viewer/billing.env`，**不进 git**，unit 里 `EnvironmentFile=` 读）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `GTO_SESSION_SECRET` | —（必填） | 签 token 的密钥。`openssl rand -hex 32` 生成 |
| `GTO_APP_APPLE_ID` | — | App 的数字 Apple ID（ASC 的 App 信息页）。**不设只认沙盒**，正式环境的购买换不到 token（启动时会打警告） |
| `GTO_BUNDLE_ID` | `cn.byutech.nashpad` | |
| `GTO_FREE_SPOTS` | `3` | 免费每天几个新局面 |
| `GTO_FREE_KP_PREFIX` | `S1H.F` | 免费能做的学习单元（kp 前缀） |
| `GTO_SESSION_EXEMPT` | `gto` | 不查 token 的 Basic Auth 账号，逗号分隔 |
| `GTO_USAGE_DB` | `./usage.sqlite` | 额度表；线上用 `--usage-db /var/lib/gto-viewer/usage.sqlite` |

改额度要 `systemctl restart gto-viewer`（会重启线上速查，先问）。

**首次上线**（会重启线上速查，先问用户）：

```bash
# 1. 服务器上建 env 文件（systemd 以 root 读，600 就行）
ssh ecs-ark 'umask 077; printf "GTO_SESSION_SECRET=%s\nGTO_APP_APPLE_ID=6826159689\n" "$(openssl rand -hex 32)" > /opt/gto-viewer/billing.env'
# 2. 新 unit（venv 的 python、EnvironmentFile、StateDirectory、--require-billing）
scp scripts/gto-viewer/deploy/gto-viewer.service ecs-ark:/etc/systemd/system/ && ssh ecs-ark systemctl daemon-reload
# 3. Caddy：/viewer 段的 reverse_proxy 换成 deploy/caddy-viewer.snippet 里带 header_up 的写法
#    caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
# 4. 代码 + venv + 依赖，然后重启
./scripts/gto-viewer/deploy/deploy.sh
```

venv 要系统有 `python3-venv`（v2 库服务已经在用 venv，应该有）。依赖钉在 `requirements.txt`，
导入后进程多约 30 MB（`MemoryMax=350M` 之内）。Apple 根证书 `certs/AppleRootCA-G3.cer` 是公开的，
SHA-256 指纹 `63343ABF…653E9179`，2039 年到期。

**轮换 `GTO_SESSION_SECRET`**：改 `billing.env` 里的值，`systemctl restart gto-viewer`。旧 token 全部作废，
App 收到 403 `session_required` 会自动重换一次再发原请求，用户无感；免费额度在 `usage.sqlite` 里按
`appTransactionId` 记，不受影响。密钥泄露了就这么换（拿到密钥就能给自己签 Pro token）。

**本机测试付费流程**（模拟器 + Xcode 的 StoreKit 配置）：在 Xcode 打开 `Products.storekit`，
Editor › Save Public Certificate 导出证书，然后

```bash
GTO_SESSION_SECRET=dev python3 server.py --lan --trust-xcode-storekit ~/Downloads/StoreKitTestCertificate.cer
```

（要先 `pip install -r requirements.txt`）。`--trust-xcode-storekit` 让 Xcode 本地签的 JWS 也算数 ——
Apple 的库对 Xcode 环境是直接跳过验签的，这里改成拿这张证书的公钥验 ES256。**线上绝不能带**。
本机没有 Caddy，浏览器打开页面会被要 token；`curl -H 'X-Auth-User: gto'` 可以走豁免账号。

## AI 问答代理（`/api/ai/chat`，ai_proxy.py）

App「问答」页签的大模型调用走这里：App 发 chat completions 的 `{messages, tools, temperature}`，
服务端加上模型名、`max_tokens` 和 DeepSeek 密钥转过去，响应体原样回。密钥只在服务器上。

- **谁能用**：付费开着时要 `X-Gto-Session`（403 `session_required` 时 App 会重换一次 token）。Pro 每天
  `GTO_AI_PRO_DAILY` 次**模型调用**（一个问题一般 2～3 次），到顶回 429；免费每天 `GTO_AI_FREE_DAILY` 次，
  默认 0 → 402 `{"code":"pro_required","reason":"upgrade"}`，App 弹付费页。豁免账号（`GTO_SESSION_EXEMPT`）算 Pro。
  付费关着（本机开发）谁都能用。次数记在 `usage.sqlite` 的 `ai_usage` 表，按 UTC 日；上游出错的那次退回。
- **报文限制**：请求体 ≤ 256 KB（超了 413），消息 ≤ 80 条、每条 ≤ 16000 字，工具 ≤ 4 个；
  App 传的 `model` / `max_tokens` 一律不认。
- **上游出错**：DeepSeek 的 402（余额不足）/ 401 / 5xx → 503，429 → 429，400 → 502，连不上 / 超时 → 504。
  **绝不回 402** —— App 把 402 当成「要升级」。
- **日志不带内容**：日志一行 `AI <atid 前 12 位> <状态> <耗时> tokens <输入>+<输出>`。对话内容只进下面的
  会话存档（MySQL），不进 journal。

| 变量 | 默认 | 说明 |
|---|---|---|
| `GTO_AI_KEY` | 无 | DeepSeek 密钥；不设 = AI 关，`/api/ai/chat` 回 404 |
| `GTO_AI_ENDPOINT` | `https://api.deepseek.com/chat/completions` | OpenAI 兼容的接口地址 |
| `GTO_AI_MODEL` | `deepseek-chat` | |
| `GTO_AI_MAX_TOKENS` | `1500` | |
| `GTO_AI_PRO_DAILY` | `300` | Pro 每天几次模型调用 |
| `GTO_AI_FREE_DAILY` | `0` | 免费每天几次（积分方案定了再改） |
| `GTO_AI_TIMEOUT` | `60` | 秒 |

线上开：把 `GTO_AI_KEY=sk-…` 加进 `/opt/gto-viewer/billing.env`，`systemctl restart gto-viewer`，
启动日志里有一行 `AI 开：…`。本机试：

```bash
GTO_AI_KEY=sk-… python3 server.py --lib <任意目录>   # 付费关着，curl 直接打 /api/ai/chat
```

测试：`python3 test_ai_proxy.py`（假上游，不连 DeepSeek）。

### 会话存档（`ai_archive.py`，MySQL）

给我们自己看（攒评测集、查答错的），不是给用户换机同步用的。每次调到了上游就记一行：

- `ai_turns`：一次模型调用一行。`new_messages` 是这次请求里**最后一条 assistant 之后**的消息（这一轮新增的：
  用户的话、点选补充、工具结果），App 每次重发的旧历史不重复存；`user_text` / `reply_text` 是摘出来的纯文本，
  在 SQL 客户端里直接能读。还有状态（200 / 上游码 / `net` / `bad-json`）、耗时、token 数、上游回的模型名。
- 同一段会话：`WHERE atid = ? AND conversation = ? ORDER BY id`（`conversation` 是 App 带的
  `X-Gto-Conversation`，不是 UUID 就记 NULL）。出错重试会让同一句话出现两次，看 `status` 区分。
- `ai_prompts`：系统提示词 + 工具清单，按 sha256 去重；`ai_turns.prompt_hash` 指过去。
- 不记 IP、User-Agent。被额度拦下的（402 / 429）没到上游，不记。App 里删会话不会删这里。
- 后台线程写，队列 200 条；库连不上 / 写不进去就丢这一条，30 秒内不再试连，**不影响回复和次数**。
  启动日志先打 `存档 开：…` / `存档 关（…）`，后台线程连一次、建表，再打 `存档 连上了：MySQL x，TLS 加密 / 明文`
  或 `存档 连不上 …：<错误>` —— 白名单、账号密码对不对看这一行。
- TLS：PyMySQL 默认 PREFERRED（服务器开了 SSL 就加密、不验证书；没开就明文）。

库用和 talktuner 同一个阿里云 RDS 实例，账号和库单独开（建库时字符集选 utf8mb4），账号要有建表权限：
两张表第一次连上时自动建（`CREATE TABLE IF NOT EXISTS`）。变量也写在 `/opt/gto-viewer/billing.env`；
用户名、密码、库名有一个空着就不存档。改了要 `systemctl restart gto-viewer`（会重启线上速查，先问）。

| 变量 | 默认 | 说明 |
|---|---|---|
| `GTO_MYSQL_HOST` | — | RDS 地址（和 talktuner 一样） |
| `GTO_MYSQL_PORT` | `3306` | |
| `GTO_MYSQL_USER` | — | 单独的账号，要有建表权限 |
| `GTO_MYSQL_PASSWORD` | — | systemd 的 EnvironmentFile 不是 shell：密码最好只用字母、数字和 `- _ .`，否则整个值加单引号 |
| `GTO_MYSQL_DATABASE` | — | |

测试：`python3 test_ai_archive.py`（假库）。真库测试见文件头的 `GTO_TEST_MYSQL_*`（建表 + 中文 / emoji 读回）。

## 手机上看

```bash
npm run gto:viewer -- --lan
```

启动时会打印手机该访问的地址（`http://192.168.x.x:5312`），同一个 Wi-Fi 下用手机浏览器
打开就行 —— 库和计算都在 Mac 上，手机只是个屏幕，所以外置盘必须插在 Mac 上、Mac 不能休眠。

页面是响应式的：窄屏自动变成单栏，顺序是**动作线 → 整体频率 → 网格 → 组合明细**（先看结论
再看细节），动作按钮按 44pt 的触控高度排，剧本那一行可以横滑。触屏没有悬停，所以点开某个
手牌时，类别层的逐动作频率会直接写在「组合明细」里，不再只藏在 tooltip。

`--lan` 等于绑 `0.0.0.0`，**服务没有鉴权** —— 家里的 Wi-Fi 可以，公共网络不要开。

## 怎么用

整个局面都是选出来的 —— 翻前线、公共牌、动作线、尺寸、看哪一侧、拿什么牌：

| 选什么 | 怎么选 |
|---|---|
| **翻前** | 两样：**行动**（开池-跟注 / 3-bet / 4-bet）+ **SPR**（那个行动下有哪些深度就列哪些）。SPR 按钮下面的小字说明这条线是什么（单挑 / 六人·盲对盲 / 六人·冷跟 3-bet / 旧图表范围），选完下面一行给出落到的那套树、翻前线、底池、后手、范围来源。桌型和范围版本不用配 —— 它们跟着 SPR 走。没解过的（跛入、六人 4-bet 无位置、六人开池方有位置）是灰的，点一下说明为什么没有 |
| **公共牌** | 直接敲 `Ah7h2c`，或点「点选」开牌堆。**第四张当转牌**：敲 `Ah7h2c Ks`，走到发牌节点会自动发出去 |
| **动作线** | 点动作按钮，或按数字键 `1`–`9`。`Backspace` 退一步，`Esc` 清空，点动作线上任意一步跳回那步之前 |
| **尺寸** | 菜单里的档位直接点；菜单外的自己输（`50%` / `8bb` / `2.5x`），按伪调和映射落到最近一档，动作线上标成 `下注 50% ≈ 3.75bb（75% 池）`，鼠标悬停说清楚映射了多少 |
| **看哪一侧** | 网格右上角切换：**行动方策略**（动作颜色堆叠）↔ **对手到达范围**（填充高度 = 这个手牌类别还剩多少）↔ **EV**（逐手 EV 热力图，只有翻牌根节点能点）。三个都是预计算好的 |
| **EV** | 翻牌根节点：网格切到 **EV**，底色按 EV 高低铺（图例给区间，悬停给这个类别的逐动作 EV 和频率）；点开某个手牌，组合明细表会多出**逐组合、逐动作的 EV** 和整手 EV，最高的一档加粗。图例末尾是求解器自己的范围平均 EV，两边相加正好等于底池 |
| **英雄手牌** | 填 `AsKd`，网格上高亮它所在的格子，右下角给这手牌在当前节点的逐动作频率；在翻牌根节点还会给 `.json` 里的**精确逐动作 EV**。一手牌两边范围都有（比如 88）会两边都列出来 |

## 「为什么这么打」

点开任何一个手牌，明细下面会有一张解释卡。上面**每个数都是查出来或算出来的**，
没有一个是估的，四段来源不同：

| 那一行 | 从哪来 | 准不准 |
|---|---|---|
| **牌型 / 听牌** | 五张牌评出来（`handeval.py`），听牌按补牌张数说 | 确定 |
| **此刻强弱** | 用同一套评牌把双方到达范围排序：在自己范围里强过多少、领先对手范围多少（对手那边扣掉跟这手牌撞牌的组合） | 确定，但是**此刻摊牌谁大**，不是胜率 |
| **对手面对每档的应对** | 直接读子节点上对手的策略，按他的到达权重加总 | 确定 |
| **根节点 EV** | 求解器写在 `.json` 里的逐动作 EV | 确定，但**只有翻牌根节点有** |

**故意不算权益/胜率**：那要枚举转牌河牌，要么慢要么带蒙特卡洛噪声，而这张卡的价值
就在于每个数都精确。想知道"跟下去能不能赢"，看的是对手的应对和 EV 那两行。

读的时候有个坑：**均衡里被混合的几档 EV 本来就该相等**（这就是混合的定义），
所以 99 那种三档都混的手，EV 一行看不出高下 —— 差的那 0.0x bb 是求解残差。
选哪一档的信息在对手的应对里。反过来，被完全放弃的档位 EV 会明显更低
（8h As Tc 上的 76s：过牌比下大注低 0.32bb，所以过牌频率 0）。

同一个类型里花色不同打法常常不同，所以卡片按「牌型 + 听牌」分组，不平均掉差异 ——
比如 8h As Tc 上的 KQs，带后门同花的三个组合打 66% 池 60.8%，不带的 K♦Q♦ 打 75.7%。

右栏给的是节点信息：行动方是谁、底池 / SPR / 后手、双方还剩多少组合在范围里、整条到达范围的
整体频率，以及**这棵树的下注菜单和深度**（求解时定死的，见下）。

## 边界

- **只到转牌。** 库的导出深度是 turn（河牌节点占全树 98%，存下来是 TB 级）。走到河牌
  会停在发牌节点 —— 河牌要实时重解，那是游戏服务器里 `river-resolver.ts` 的事。
- **下注菜单不能选，深度只能在预计算的档位里选。** 菜单是求解时定死的（S1H 是 flop 33%/75%、
  turn 75%/125%、river 75%/150%、加注 2.5x），菜单外的尺寸只能**映射**到最近一档，映射之后
  的底池和策略都按映射值走（`LIBRARY_V1.md` §5.2）。深度同理：能选的 SPR 就是九条线各自解
  出来的那几个 —— **19.5 / 16.2 / 5.3 / 4.5 / 4.0 / 1.8**，别的深度要重解 1755 个面。
- **牌面自动归一。** 库里只有 1755 个规范形，工具会做花色置换，页面上显示的规范形只是
  给你对照用。同构的牌面（比如彩虹面上换个花色的转牌）拿到的是同一份解，这是对的。
- **单挑的 OOP 是 BB，不是 SB。** 单挑里 SB 就是按钮位，翻前先说话、翻后**最后**说话，
  所以翻后 BB 才是无位置那个。六人桌的盲对盲（S1P）反过来 —— SB 开池、SB 是 OOP。
  范围构成可以对：S1H 的 OOP 里没有 AA/KK/QQ（BB 拿这些去 3-bet 了），IP 里有（SB 开池范围）。
  页面在剧本那一行直接写出翻后谁先说话。
- **范围是剧本定死的。** 手牌不在该剧本的翻前范围里，网格上就是空格 —— 不是 bug，
  S3/S3H 的范围本来就只有十几个手牌类型。
- **EV 只有翻牌根节点有**（网格上的 EV 档在别处是灰的）。 求解是解到河牌的，所以根节点那份逐手 EV 是全局精确值；
  但导出只存了到转牌的**策略**，EV 不是策略、当时没一起导出。根节点以下要 EV 只能重解
  （本机有 `ev_table`，一个面按云上均值 7.7 分钟；VPS 上不能跑）。IP 侧在根节点不行动，
  所以只有整手 EV 没有逐动作 EV；旧的 S1/S2/S3 连 IP 整手 EV 也没存。
- **到达权重用求解器存的翻前权重**（`.json` 的 `normalized_weights`，按最大值归一）。
  实测 S1H 的 Q9s/QTs = 0.484，和图表里 48.3% 的跟注频率对得上；改之前按均匀 1.0 算，
  根节点的聚合频率最多能偏 4.4 个百分点，现在是 0.04（量化噪声级别）。
  旧的 S1/S2/S3 没存 IP 侧权重，那一侧仍按满权重算，页面上标出来。
- 没有鉴权，只绑 `127.0.0.1`。别把 `--host` 改成 `0.0.0.0` 挂到公网上。

## 结构

- `server.py` —— 纯标准库 HTTP 服务。放在 `scripts/` 下，`npm run build:server` 不会打包它，
  线上那两个库服务也不受影响。
- `lib_backend.py` —— 读取层适配器，让**同一份** `server.py` / `index.html` 两边都能跑：
  本机走本仓库 `sidecar.py` + gto-trainer 的 `bot.py`（明文 `.gtof`），线上走 holdem-notebook
  的 `gtolib`（`.gtof.gz` 透明解压）。两个读取器实测对同一个节点返回**逐字节相同**的响应。
- `billing.py` —— 付费：验 Apple 签名、签 / 验 token、免费额度表（见上面「付费」）。
  Apple 的库只在开了付费时才导入。
- `handeval.py` —— 纯标准库的评牌：五/六张牌的摊牌大小、牌型的中文说法、听牌标记。
  只回答「此刻谁大」，不做权益模拟（见上面「为什么这么打」）。
- `index.html` —— 单文件页面，无构建、无 CDN（离线可用）。
- 接口：`GET /api/scenarios`（九条线 + 三个维度的取值 + 没解的线和原因）、
  `POST /api/node`（牌面+剧本+动作线 → 节点、双方网格、尺寸映射结果）、
  `POST /api/combos`（某个手牌类型的逐组合明细）、
  `POST /api/hand`（一手具体的牌：在哪一侧、怎么打、根节点 EV）、
  `POST /api/explain`（解释卡：牌型、相对强弱、对手对每档的应对、根节点 EV；
  `hand` 给类型或具体组合都行，`side` 可选，默认行动方）。
