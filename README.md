# 会员订阅台账（subtrack）

[![CI](https://github.com/irinsann/subtrack/actions/workflows/ci.yml/badge.svg)](https://github.com/irinsann/subtrack/actions/workflows/ci.yml)
[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-yellow.svg)](LICENSE)

一个可以部署到 **Cloudflare Workers** 或 **Cloudflare Pages** 的小服务，用来记录各个会员的价格和到期时间。

> **线上演示**：https://subtrack.irin.im （自定义域名，已绑定到 Worker `subtrack`，通过 Cloudflare Access `irin-auth.cloudflareaccess.com` 鉴权。Cloudflare Workers + 远程 D1。**Fork 自部署时请换成自己的 D1、域名与 Access 配置，见下方「Fork 与自部署提示」。**）

- 后端：Cloudflare Worker（原生 ES module，无框架、无运行时依赖）
- 数据库：Cloudflare **D1**（SQLite）
- 前端：原生 HTML/CSS/JS，移动端自适应；界面字体 Fraunces + Manrope 随站点打包（SIL OFL），不依赖外部 CDN
- 鉴权：Cloudflare Access（`irin-auth.cloudflareaccess.com`）边缘拦截 + Worker 内 RS256 JWT 纵深验签
- 货币：人民币（CNY）/ 美元（USD）双币种，**美元自动按实时汇率折算成人民币**

---

## 界面预览

界面方向是「续费簿」：冷调纸面上放一张奶油黄订阅票据和一块深墨色续费索引，会员行左侧用大字日期戳回答「还有几天到期」，右侧把原币价格、月均和日均排成账目；日均成本用奶油黄荧光笔轻轻标出。金额、汇率与天数使用 Fraunces 衬线数字，界面与中文回退到 Manrope / 苹方，品牌名用宋体。

![主界面](screenshots-main.png)

<details>
<summary>更多截图：新增会员自定义起止时间并自动算周期 / 永久会员 / 汇率弹窗 / 详情抽屉 / 表单 / 登录页 / 移动端 / 深色模式</summary>

**新增会员：自定义服务起止时间，周期自动计算** — 自由填写开始与结束日期，自动识别周期并实时显示剩余天数

![自定义起止时间自动算周期](screenshots-daterange.png)

**永久会员** — 新增会员时打开「永久会员」开关，填写一次买断价格与开通时间，无到期日

![永久会员选项](screenshots-lifetime.png)

**汇率管理弹窗** — 查看来源、自动/手动模式、手动覆盖或恢复自动更新

![汇率弹窗](screenshots-fx.png)

**美元会员详情抽屉** — 当前订阅进度、折合人民币的月均 / 日均成本双卡、历史记录

![详情](screenshots-detail.png)

**新增价格记录** — 选择美元后实时折算人民币，并实时预估月均 / 日均成本、预览推算出的到期日

![表单](screenshots-form.png)

**登录页**

![登录](screenshots-login.png)

**移动端（390px）**

<img src="screenshots-mobile.png" width="300" alt="移动端" />

**深色模式**

![深色模式](screenshots-dark.png)

</details>

---

## 功能

| 模块 | 说明 |
| --- | --- |
| 会员管理 | 新增 / 编辑 / 删除会员，记录平台、分类、负责人、备注、是否自动续费 |
| 价格记录 | 每个会员可有多条价格记录（一次购买/续费一条），币种可选**人民币（CNY）或美元（USD）** |
| 自动算到期 | 新增会员的首条记录直接选择任意**服务开始时间**与**结束时间**，自动识别周期（按天 / 周 / 月 / 季 / 半年 / 年，或自定义 X 天 / 周 / 月 / 年）并实时显示剩余 / 已过期天数；记录表单仍支持手动选周期与到期日 |
| 永久会员 | 一次买断、无到期日：新增会员可勾选「永久会员」，记录表单也可选择「永久」周期；卡片显示 `∞ 永久有效`，不计入月均 / 日均与续费提醒，不显示续费入口 |
| 到期提醒 | 顶部深墨「续费概览」统计在册 / 有效 / 7 天内到期 / 已过期；每行会员用大字日期戳标出剩余或已过天数，列表按紧急程度排序 |
| 日成本 | 每条记录自动计算**日均成本**；卡片、详情抽屉、历史记录、新建表单实时预估、CSV 导出和 API 全部提供 |
| 成本对比 | 自动把不同周期的价格折算成「月均」「日均」；美元金额同时折合人民币，列表可按月均或日均成本排序 |
| 自动汇率 | 美元 → 人民币汇率每 12 小时自动更新，缓存在 D1；支持在界面手动设置固定汇率并恢复自动更新 |
| 人民币合计 | 顶部主卡同时显示「折合人民币 · 月成本」与「日均成本」胶囊，分别汇总人民币与美元折算后的月均 / 日均成本 |
| 一键续费 | 从上一期到期日的次日开始，自动生成新一期记录 |
| 导出 | 一键导出 CSV（带 BOM，Excel 直接打开不乱码，含「折合人民币月成本」「折合人民币日成本」列）或 JSON 备份 |
| 登录保护 | Cloudflare Access（`irin-auth.cloudflareaccess.com`）边缘认证 + Worker 内 RS256 JWT 验签（校验签名、`iss`、`aud`、有效期及可选 `OWNER_EMAIL`） |

### 交互与操作逻辑

- **键盘效率**：按 `/` 或 `⌘K / Ctrl+K` 直接聚焦搜索框；搜索框内按 `Esc` 清空关键词并恢复列表；排序方式（到期时间 / 名称 / 剩余天数 / 月均 / 日均）会记在本机浏览器里，刷新后保留。
- **空状态有下一步**：搜索或筛选无结果时提供「清除搜索和筛选」按钮，点击后恢复完整列表并把焦点送回搜索框；新账号空列表时提供「新增第一位会员」按钮。
- **抽屉与弹窗焦点**：打开抽屉后焦点进入面板，`Tab` / `Shift+Tab` 只在当前抽屉或弹窗内循环；关闭后焦点回到原触发按钮或会员卡片。删除确认框默认聚焦更安全的「取消」，点遮罩或按 `Esc` 等同取消，不会留下挂起的流程。
- **防误触丢内容**：新增会员、新增/编辑记录、续费表单有未保存修改时，点遮罩或按 `Esc` 不会直接关闭，而是提示先保存或点「取消」；点「取消」才明确放弃。提交时按钮显示「保存中… / 创建中… / 续费中…」，避免重复点击。
- **出错时直接定位**：服务端校验失败（如重名、金额非法、日期不合法）会在表单内提示，自动聚焦出错的字段并标红；开始修改该字段时红色描边立即撤掉。
- **创建后连贯操作**：新增会员成功后自动打开该会员的详情抽屉，可以直接继续补充价格记录或续费。
- **按情境突出主操作**：已过期或 7 天内到期的会员，详情抽屉把「立即续费」作为主按钮；有效会员则把「新增价格记录」作为主按钮。历史旧记录只保留编辑 / 删除，不再提供续费入口，避免对旧周期重复续费造成重叠；续费弹窗会实时预览新一期的起止日期。
- **周期自动计算**：新增会员的首条记录不再手选周期，也不再分「按开始日 / 按结束时间」两种模式；自由填写服务开始与结束日期后自动识别周期并实时预览。编辑或续费记录仍沿用原周期，编辑现有自定义周期记录时也保留自定义时长。
- **永久会员选项**：新增会员的「首条价格记录」区域提供永久会员开关；开启后只需填写买断价格（可留空按 0 元记录）与开通时间，系统自动写入 lifetime 记录并跳过到期日、自动续费与月均 / 日均折算。已有会员也能在新增 / 编辑记录时把周期改为「永久」，或从永久改回普通周期。

### 到期日规则

「到期日」按行业惯例理解为 **当天仍然可用，次日才算过期**。

| 开始日期 | 周期 | 到期日 | 说明 |
| --- | --- | --- | --- |
| 2024-01-01 | 按月 | 2024-01-31 | 覆盖整个自然月 |
| 2024-01-15 | 按月 | 2024-02-14 | 同一天对齐，覆盖 31 天 |
| 2024-01-31 | 按月 | 2024-02-29 | 目标月没有 31 号，取当月最后一天 |
| 2024-03-01 | 按季 | 2024-05-31 | 三个自然月 |
| 2024-01-01 | 按年 | 2024-12-31 | 十二个自然月 |
| 2024-01-01 | 按周 | 2024-01-07 | 含首日共 7 天 |
| 2024-01-01 | 自定义 14 天 | 2024-01-14 | 含首日共 14 天 |

### 新增会员：自定义服务起止时间，自动计算周期

「首条价格记录」已合并为**单一的日期区间**：不再有「按开始日推算 / 按结束时间倒推」切换，也不需要手选周期。价格、币种下方直接填写可自由修改的 **服务开始时间** 和 **服务结束时间（到期日）**，系统实时显示：

```text
自动周期：自定义（每 45 天） · 开始日期 → 结束日期     剩余 N 天
```

周期识别规则（起止日期均含首尾，与到期日「当天仍可用」口径一致）：

1. **优先匹配标准周期**：若区间正好等于从开始日按 `day / week / month / quarter / half_year / year` 正向推算出的完整周期，直接存为该标准周期。例如 `2027-01-01 → 2027-03-31` 识别为「按季」，`2027-01-01 → 2027-12-31` 识别为「按年」，`2024-01-31 → 2024-02-29` 识别为「按月」。
2. **否则归为自定义周期**：优先识别完整的 2 年及以上 / 2 个月及以上 / 2 周及以上，最后才按天表达。例如 `2024-01-15 → 2024-03-14` 为「每 2 个月」，`2027-01-01 → 2027-01-14` 为「每 2 周」，`2027-01-01 → 2027-02-14` 为「每 45 天」。
3. **金额折算随自动周期生效**：沿用现有日均 / 月均口径，例如 90 元的 45 天自定义周期会折算为月均 ¥60、日均 ¥2；详情抽屉会显示 `¥90 / 45 天`。首条记录仍可选：不填价格就只创建会员，不生成记录。
4. **非法区间会即时提示并阻止提交**：缺少开始 / 结束时间或结束早于开始时，预览条变红并说明原因，提交时自动聚焦出错字段；极端零散区间超过 36500 天（约 100 年）且无法用整年 / 整月 / 整周表达时会提示无法自动计算。自定义 `period_value` 取值范围已同步放宽到 `1–36500`。
5. **实时状态**：剩余大于 7 天为绿色 `剩余 N 天`；1–7 天为琥珀色；当天到期显示 `今天到期`；已过显示红色 `已过期 N 天`。

> 兼容能力仍保留：`POST /api/members` 的 `record` 或 `POST /api/records` 同时传 `start_date` + `expiry_date` 且省略 `period` 时，服务端会用同一套 `inferPeriodFromRange` 自动计算周期；只传 `expiry_date` + `period`（省略 `start_date`）时，仍会用 `inferStartFromExpiry` 倒推参考开始日。

### 永久会员（一次买断，无到期日）

- **新增会员**：在「首条价格记录」打开「永久会员」开关后，结束时间隐藏，开始时间改称「开通时间」，价格改称「买断价格（可留空）」，自动续费暂时禁用；预览条显示 `永久会员 · 自 YYYY-MM-DD 起长期有效，无到期日 / 永久有效`。即使买断价格留空也会写入一条 0 元的 `lifetime` 记录，确保会员立即成为永久会员。
- **记录表单**：周期下拉新增「永久」选项，已有会员可以新增一条永久买断记录，或把普通记录改成永久；编辑永久记录时隐藏到期日与月均 / 日均预估，改称「开通日期」，切回普通周期时两处会自动恢复。
- **卡片与筛选**：左侧日期戳为 `∞ / 永久有效`，徽标为「永久会员」，价格显示 `¥xxx / 永久`，成本胶囊为「一次买断 / 永久有效」；不再显示到期日与自动续费标记。筛选栏新增「永久」，顶部「有效」统计包含永久会员并标注「含 N 位永久会员」，但 `summary.counts.lifetime` 单独计数。
- **详情抽屉**：当前卡切换为永久主题，展示买断价与「永久会员 · 长期有效」说明，不显示进度条、月均 / 日均双卡、到期日或「续费」按钮；历史记录保留「一次买断 · 不计月均 / 日均」标签与编辑 / 删除操作。
- **费用口径**：永久会员的买断价计入会员的 `total_paid` / `total_paid_cny` 与历史累计花费，但**不计入**月均成本、日均成本、顶部月开销 / 日均合计；`monthly_cost`、`daily_cost` 及对应人民币折算值均为 `0`，也不能调用续费接口（返回 400）。
- **存储与 API**：周期值为 `lifetime`；数据库 `expiry_date` 使用最远未来哨兵 `9999-12-31` 以满足非空约束。`period=lifetime` 时以 `start_date` 为开通日期，忽略传入的到期日并强制 `auto_renew=0`；返回记录带 `is_lifetime: true`、`status: "lifetime"`、`days_left: null`。续费接口对永久记录返回「永久会员无需续费，也无法生成下一期记录」。
- **导出**：JSON 保留 `period: "lifetime"` 与哨兵到期日；CSV 的到期日期列导出为 `永久`，状态列导出 `lifetime`。

> 永久会员属于一次买断，不属于周期性订阅：不参与到期提醒、排序中的紧急程度最低，按成本排序时排在末尾。由已过期 / 有效会员转换时，历史记录全部保留，最新一条永久记录成为当前订阅；删除或改回普通周期后按最新剩余记录重新计算状态。

---

## 美元 / 人民币与自动换算

### 界面里能看到什么

- **新增会员 / 新增记录 / 续费** 的「币种」下拉只提供 `人民币（CNY）` 与 `美元（USD）`。
- 每张会员凭条左侧是到期刻度（如 `4 天后到期`、`12 天前过期`），右侧是原币价格与 `月均 / 日均` 两行账目；人民币卡片显示原币金额，美元卡片显示折合人民币金额。
- 价格框下面会实时显示折算提示，例如 `≈ ¥67.04（按 1 USD = ¥6.7038 折算）`；切回人民币自动隐藏。
- 新增 / 编辑价格记录时，表单底部会实时出现成本预估条：例如 `月均成本 ≈ ¥67.04（原币 $10.00）· 日均成本 ≈ ¥2.21（原币 $0.33）`；切到人民币显示原币金额。
- 会员卡片：右侧上方显示原币价格（如 `$20 /月`），下方用两个成本胶囊显示折合人民币的 `月均 ≈ ¥134.08` 与 `日均 ≈ ¥4.49`；人民币卡片显示 `月均 ¥99` 与 `日均 ¥3.30`。
- 顶部主卡：左侧显示折合人民币的月成本总额与拆分说明 `含美元 $28.00 折合 ¥187.71 · 人民币部分 ¥246.33`；右上角新增「日均成本」胶囊，汇总每条记录折算后的日均成本（如 `¥14.52 / 天`，美元部分同样按当前汇率自动折算）。
- 详情抽屉：当前订阅用两张成本卡分别展示「月均成本」和「日均成本」；美元记录显示折合人民币金额，并标注原币月均 / 日均金额与折算汇率。每条历史记录也带月均、日均标签；累计花费给出折合人民币。
- 排序：工具栏可按「按月均成本」或「按日均成本」排序，美元记录统一按折合人民币后的数值比较。
- 导出 CSV：包含「折合人民币月成本」「折合人民币日成本」列；JSON 导出附带当前 `fx` 汇率快照和每条记录的 `monthly_cost_cny`、`daily_cost_cny`。

> **日均成本口径**：按标准周期天数折算，`日均 = 本期价格 ÷ 周期天数`，`月均 = 日均 × 30`。标准天数为：按天 1 天、按周 7 天、按月 30 天、按季 90 天、半年 180 天、按年 360 天；自定义周期按所选时长折算（天=1、周=7、月=30、年=365）。这是用于横向比较的标准化日均值，不等于按实际自然日覆盖天数平摊；页面保存和到期判断仍使用真实日期。

### 汇率从哪来

Worker 同时请求两个免费公开接口，谁先成功用谁（无需 API Key）：

1. **Frankfurter** — `https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY`（欧洲央行参考汇率）
2. **ExchangeRate-API** — `https://open.er-api.com/v6/latest/USD`

规则：

- 汇率保存在 D1 的 `settings` 表（key = `fx.usd_cny`），**12 小时内直接复用缓存**，不会每次打开页面都请求外网。
- 超过 12 小时后的首次读取自动刷新；来源、更新时间和更新方式显示在「汇率」弹窗里。
- **手动设置**：点主卡底部汇率条 → 输入 `1 USD = ? CNY`（1–20 之间）保存，进入手动模式，暂停自动更新，直到你点「恢复自动更新」。
- **实时接口失败时**：优先保留上一次的缓存汇率并标记为「缓存汇率」提示；如果从未成功拉取过，则依次回退到环境变量 `USD_CNY_RATE` → 内置默认参考值 `7.2`。默认值只用于保证离线/断网时页面仍可用，不代表实时行情。
- 换算公式：`人民币金额 = 美元金额 × 汇率`，展示与合计保留两位小数（四舍五入）。

> 关于旧数据：本次改动前若已存在其它币种（EUR / GBP 等）记录，它们仍会正常展示，但不会计入人民币合计；编辑或续费这类记录时，币种会要求改选为人民币或美元。新写入只接受 CNY / USD。

### 可选环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `USD_CNY_RATE` | 否 | 兜底汇率（1–20）。仅在从未成功拉取实时汇率且无缓存时使用，例如设为 `7.2` |

> 正常情况下不需要设置，Worker 会自动联网获取。想固定汇率又不想每次手动设置，也可以用它做初次兜底；不过缓存过期后的首次读取（或点「立即刷新汇率」）一旦成功获取实时值仍会覆盖它。若希望长期固定，请用界面「手动设置」。

---

## 目录结构

```
subtrack/
├── src/
│   ├── index.js            # Worker 入口与所有 API 路由
│   └── lib/
│       ├── dates.js        # 日期/周期/成本折算（纯函数，前后端共用）
│       ├── fx.js           # USD→CNY 汇率：拉取、缓存、手动覆盖、失败回退
│       ├── store.js        # D1 数据访问层
│       └── auth.js         # Cloudflare Access RS256 JWT 验签与本地开发跳过开关
├── web/                    # 前端源码（构建时复制到 public/）
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── fonts/              # Fraunces / Manrope 可变字体（woff2）及 OFL 许可文本
├── functions/api/          # Pages 部署方式用的 Functions 入口（Worker 方式不需要）
├── migrations/
│   ├── 0001_init.sql       # 会员 / 记录表
│   └── 0002_settings.sql   # 汇率缓存配置表
├── build.mjs               # 构建：web/ → public/
├── wrangler.jsonc          # Worker + 静态资源 + D1 绑定
├── scripts/
│   ├── cf.mjs              # 持久授权包装：所有远程 Wrangler 命令复用 .wrangler-auth/
│   ├── gh.mjs              # 内置 GitHub CLI 包装：复用 .gh-auth/ 的 GitHub 授权
│   ├── deploy-pages.mjs    # 可选：部署到 Pages
│   ├── ui-smoke.mjs        # 可选：基础界面冒烟测试
│   ├── ui-fx-smoke.mjs     # 可选：美元换算 / 汇率弹窗冒烟测试
│   ├── ui-interaction-smoke.mjs # 可选：快捷键、脏表单、焦点、续费预览等交互冒烟
│   ├── ui-daterange-smoke.mjs # 可选：新增会员自定义起止时间、自动算周期界面与落库冒烟
│   └── ui-lifetime-smoke.mjs # 可选：永久会员开关、永久态卡片/抽屉/筛选与落库冒烟
└── test/                   # node:test 单元测试 + API 集成测试
```

---

## 本地开发

需要 Node.js **22.5+**（推荐 24），并安装依赖：

```bash
npm install          # 或 pnpm install
```

### 1. 配置本地变量

```bash
cp .dev.vars.example .dev.vars
```

编辑 `.dev.vars`：

```ini
ACCESS_TEAM_DOMAIN=irin-auth.cloudflareaccess.com
ACCESS_AUD=你的-Access-应用-AUD
# 可选：额外按邮箱二次校验
# OWNER_EMAIL=you@example.com
# 可选：实时接口失败且从未缓存时的兜底汇率
# USD_CNY_RATE=7.2
DEV_BYPASS_AUTH=1 # 仅本地开发生效，跳过 Cloudflare Access 校验
LOCAL_DEV=1       # 本地 wrangler dev 跳过 HTTPS 强制跳转（示例文件已内置）
```

### 2. 初始化本地数据库

```bash
npm run db:migrate:local
```

### 3. 启动

```bash
npm run preview      # 先构建前端，再启动 wrangler dev
# 打开 http://127.0.0.1:8787
```

其它常用命令：

```bash
npm test             # 单元测试 + API 集成测试（61 个用例）
npm run build        # 只构建前端到 public/
npm run dev          # 只启动 wrangler dev（不重新构建）
```

> 本地开发时 Worker 也会尝试访问上面两个公开汇率接口；如果本机无法联网，会自动回退到 `USD_CNY_RATE` 或内置默认值，并在顶部汇率条显示「默认参考值 / 缓存汇率」，不影响其它功能。测试套件使用注入的假数据源，不依赖外网。

---

## GitHub 连接（可选）

已在本机连接 GitHub 账号 **irinsann**（`irin`），并已创建、推送公开仓库 **https://github.com/irinsann/subtrack**（分支 `main`）。

- GitHub CLI v2.108.0 安装于项目内 `.tools/gh/`（下载时按官方 SHA-256 校验，已 gitignore，无需系统安装）。
- 授权保存在项目内 `.gh-auth/hosts.yml`（已 gitignore；目录 `700`、文件 `600`），使用 GitHub 的可自动续期 OAuth 凭据；token 不会进入项目源码。
- 该凭据具备 `repo`、`read:org`、`gist`、`workflow` 权限；等同于你的 GitHub 登录态，不要提交、截图或分享 `.gh-auth/`。
- 本机仓库在 `.git/config` 中配置了仅对该仓库生效的 credential helper（`.gh-auth/git-credential-helper.sh`，已 gitignore），所以 `git fetch` / `git push` 会自动复用 gh 的登录态；不会修改全局 git 配置。重新克隆仓库后如需复用，可用 `npm run gh -- auth setup-git` 或统一走 `npm run gh -- repo clone`。

```bash
npm run gh -- auth status          # 查看账号与授权状态（token 已脱敏）
npm run gh -- api user             # 验证 GitHub API 连接
npm run gh -- repo list            # 查看有权限的仓库
npm run gh -- issue list -R owner/repo
```

授权失效或撤销后重新登录：

```bash
npm run gh:login
```

> `scripts/gh.mjs` 只给子进程设置 `GH_CONFIG_DIR`，不会修改全局 `~/.config/gh`。

---

## 部署

有两条路线，任选其一。**推荐直接用 Worker 方式**：一个 `wrangler deploy` 同时发布 API 和前端，不需要维护两个项目。

### 授权：登录一次，之后复用

本机已完成一次 OAuth 授权，凭据（`oauth_token`、自动续期用的 `refresh_token`、过期时间）保存在项目内：

```
.wrangler-auth/.wrangler/config/default.toml
```

- `.wrangler-auth/` **已加入 `.gitignore`**；目录权限 `700`，配置文件和日志均为 `600`。
- `scripts/cf.mjs` 会把 Wrangler 的 `HOME / XDG_CONFIG_HOME` 固定到该目录，所以所有远程命令都不必重复登录；Wrangler 会在 access token 过期前自动用 refresh token 续期。
- 不需要手动复制/粘贴 token，也不要把 `.wrangler-auth/` 打包发给别人；它等同于你的 Cloudflare 登录态。

```bash
npm run cf:whoami                  # 查看当前授权是否有效
npm run cf -- d1 list              # 任意 Wrangler 远程命令都走持久授权
npm run cf -- secret put NAME      # 交互式写入 Secret
npm run deploy                     # 构建并部署 Worker
```

只有主动退出/撤销授权、refresh token 失效时才需要重新登录一次：

```bash
npm run cf:login
# 如需主动清除本机授权：npm run cf -- logout
```

> 注意：`deploy-pages.mjs` 也已改用同一授权包装；`dev` / `preview` / `db:migrate:local` 是本地 D1，不需要 Cloudflare 登录。

### 路线 A：Cloudflare Workers（推荐）

#### A1. 创建 D1 数据库

```bash
npm run cf:login                 # 本机已授权的话可跳过
npm run cf -- d1 create subtrack # 已有同名库时跳过
```

命令会输出一段配置，把其中的 `database_id` 填进 `wrangler.jsonc`：

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "subtrack",
    "database_id": "把这里换成你自己的 ID",
    "migrations_dir": "migrations"
  }
]
```

#### A2. 初始化线上表结构

```bash
npm run db:migrate:remote
```

#### A3. 配置 Cloudflare Access 与环境变量

1. 在 Cloudflare Zero Trust → **Access → Applications** 创建自托管应用（域名填你的站点域名，例如 `subtrack.irin.im`），并绑定仅允许本人邮箱访问的可复用策略。
2. 将应用的 Team Domain（如 `irin-auth.cloudflareaccess.com`）和 **Application Audience (AUD) Tag** 填入 `wrangler.jsonc` 的 `vars`：
   - `ACCESS_TEAM_DOMAIN`
   - `ACCESS_AUD`
3. （可选，推荐）将允许的邮箱作为 Secret 写入 Worker，做 Worker 层二次校验（不写入公开仓库）：

```bash
npm run cf -- secret put OWNER_EMAIL
```

可选：`npm run cf -- secret put TZ_OFFSET_MINUTES`，默认 `480`（东八区），用于判定「今天」。

可选：`npm run cf -- secret put USD_CNY_RATE` 设置兜底汇率（一般不需要，详见上文「美元 / 人民币与自动换算」）。

> **升级已有部署**：本次新增了 `0002_settings.sql`（汇率缓存表），更新代码后请重新执行一次 `npm run db:migrate:remote`。否则 `settings` 表不存在：实时汇率每次都要重新拉取、无法缓存，手动设置汇率会失败并只能退回默认参考值。

#### A4. 部署

```bash
npm run deploy       # = node build.mjs && node scripts/cf.mjs deploy（复用已保存授权）
```

部署完成后访问 `https://subtrack.<你的子域>.workers.dev`，用设定的口令登录。
如果要用自己的域名，在 Cloudflare 控制台 → Workers → 该 Worker → Settings → Domains & Routes 里添加。

> **关于静态资源**：`wrangler.jsonc` 里配置了 `assets` 指向 `public/`，并设置 `run_worker_first: ["/api/*"]`，
> 所以 `/api/*` 一定进 Worker，其余请求优先走静态资源，找不到时回落到 `index.html`（SPA 行为）。

### 路线 B：Cloudflare Pages

如果你更希望前端走 Pages 的免费 CDN：

1. 创建 Pages 项目（Git 集成或直接上传均可）：
   - 构建命令：`node build.mjs`（或 `npm run build`）
   - 构建输出目录：`public`
2. 在 Pages 项目里绑定 D1 数据库，**变量名必须是 `DB`**。
3. 在 Pages 项目的环境变量里添加 `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`（以及可选的 `OWNER_EMAIL`），并在 Zero Trust 为该域名创建对应的 Cloudflare Access 应用。
4. `functions/api/[[path]].js` 会被 Pages 自动识别为 `/api/*` 的处理函数（它复用同一份 `src/index.js`）。
5. 执行 `node scripts/cf.mjs d1 migrations apply subtrack --remote` 初始化线上表结构。
6. 手动上传也可以：

   ```bash
   npm run deploy:pages -- 你的-pages-项目名
   ```

> Pages 方式下 `wrangler.jsonc` 里的 `assets` 配置不生效，但不影响使用。

---

## API 一览

除 `/api/health`、`/api/session` 外，其余接口均需要有效的 Cloudflare Access JWT（`Cf-Access-Jwt-Assertion` 请求头或 `CF_Authorization` Cookie）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/session` | 当前 Cloudflare Access 登录态与配置状态 |
| GET | `/api/members` | 会员列表（含各自记录、状态、折算成本）+ 汇总 |
| POST | `/api/members` | 新增会员，可附带 `record` 字段同时写入首条记录 |
| PATCH | `/api/members/:id` | 修改会员 |
| DELETE | `/api/members/:id` | 删除会员及其全部记录 |
| GET | `/api/records?member_id=&from=&to=` | 记录列表 |
| POST | `/api/records` | 新增记录；`expiry_date` 可省略，由周期推算 |
| PATCH | `/api/records/:id` | 修改记录；改了起始日/周期会重新推算到期日 |
| DELETE | `/api/records/:id` | 删除记录 |
| POST | `/api/records/:id/renew` | 一键续费：从上一期到期日次日开始新建一期 |
| GET | `/api/summary` | 统计与到期提醒 |
| GET | `/api/rate` | 当前 USD→CNY 汇率；缓存超过 12 小时会自动刷新 |
| POST | `/api/rate/refresh` | 忽略缓存立即拉取实时汇率并恢复自动模式；失败返回 502，保留当前汇率 |
| PUT | `/api/rate` | `{ "rate": 7.25 }` 手动设置汇率（进入手动模式） |
| GET | `/api/export?format=csv\|json` | 导出 |

记录对象的主要字段：

```json
{
  "price": 85,
  "currency": "CNY",          // 新写入仅支持 CNY | USD
  "period": "month",          // day|week|month|quarter|half_year|year|custom|lifetime
  "period_value": 1,          // 仅 custom 时生效，范围 1–36500
  "period_unit": "month",     // day|week|month|year，仅 custom 时生效
  "start_date": "2026-12-01",
  "expiry_date": "2026-12-31", // lifetime 固定为哨兵 9999-12-31
  "auto_renew": 0,
  "note": ""
}
```

新增记录时可以省略 `start_date`，只要提供 `expiry_date` 与 `period`，服务端会按周期倒推参考开始日（例如 `{ price: 88, period: "month", expiry_date: "2027-03-31" }` 会得到 `start_date: "2027-03-01"` 并保留你给的 `expiry_date`）。

同时提供 `start_date` 与 `expiry_date`、且省略 `period` 时，服务端会自动识别周期：标准周期优先，否则归为自定义整年 / 整月 / 整周 / 天数（例如 `{ price: 90, start_date: "2027-01-01", expiry_date: "2027-02-14" }` 得到 `period: "custom"`、`period_value: 45`、`period_unit: "day"`）。显式传入的 `period` 始终优先，不会被覆盖。

永久会员可直接 `{ price: 199, period: "lifetime", start_date: "2026-01-01" }`（无需 `expiry_date`）。`lifetime` 记录的 `expiry_date` 固定为 `9999-12-31`、`auto_renew` 强制为 `0`、`monthly_cost` / `daily_cost` 及人民币折算均为 `0`，返回 `is_lifetime: true`、`status: "lifetime"`、`days_left: null`；`/api/summary` 的 `counts.lifetime` 单独统计，续费接口会拒绝永久记录。

返回值会额外带上派生字段：`status`（active/expiring/expired/lifetime/unknown）、`is_lifetime`、`days_left`、`monthly_cost`、`daily_cost`，以及按当前汇率折算的 `monthly_cost_cny`、`daily_cost_cny`（美元与人民币记录有值，旧的其他币种为 `null`）。

`GET /api/members`、`GET /api/summary`、`GET /api/records`、`GET /api/rate` 还会返回 `fx`：

```json
{
  "base": "USD",
  "quote": "CNY",
  "rate": 6.7038,
  "source": "frankfurter",
  "source_label": "Frankfurter · 欧洲央行参考汇率",
  "mode": "auto",
  "fetched_at": "2026-12-19T03:10:09.728Z",
  "stale": false
}
```

`summary.monthly` 与 `summary.daily` 分别为人民币口径的月成本、日成本汇总（两者字段结构相同，`usd_original` 是对应维度的美元原币合计，`usd_converted_cny` 是按汇率折算后的人民币金额）：

```json
{
  "total_cny": 434.04,
  "cny": 246.33,
  "usd_original": 28,
  "usd_converted_cny": 187.71,
  "rate": 6.7038
}
```

---

## 测试

```bash
npm test
```

- `test/dates.test.js`：日期推算、周期语义、起止日期自动识别周期、倒推开始日与成本折算的单元测试
- `test/api.test.js`：用 `node:sqlite` 模拟 D1，把 Worker 的 `fetch` 当 HTTP 入口跑完整流程（登录、CRUD、续费、导出、级联删除、鉴权失败等）
- `test/fx.test.js`：汇率校验、缓存命中、12 小时过期自动刷新、美元自动折算、手动汇率、恢复自动更新、502 保留手动值、缓存旧值/默认值/环境变量兜底、旧币种不误换算

可选的浏览器冒烟测试（需要本机装了 Chrome，且本地 `.dev.vars` 开启 `DEV_BYPASS_AUTH=1`）：

```bash
node scripts/ui-smoke.mjs http://127.0.0.1:8787
# 汇率相关的界面流程（会临时改手动汇率再恢复自动，只建议在本地/测试环境跑）
node scripts/ui-fx-smoke.mjs http://127.0.0.1:8787
# 交互与操作逻辑（会临时创建并在结尾删除一个测试会员）
node scripts/ui-interaction-smoke.mjs http://127.0.0.1:8787
# 新增会员自定义起止时间并自动算周期（会临时创建并在结尾删除一个测试会员）
node scripts/ui-daterange-smoke.mjs http://127.0.0.1:8787
# 永久会员开关、永久态卡片/抽屉/筛选与记录表单（会临时创建并在结尾删除一个测试会员）
node scripts/ui-lifetime-smoke.mjs http://127.0.0.1:8787
```

---

## 开源与自部署

- **仓库**：https://github.com/irinsann/subtrack
- **License**：[MITNC-1.0（MIT + NO CLAUDE）](LICENSE) —— 对 Anthropic 及其关联方、Claude 等排除方之外的任何人，可按 MIT 式宽松条款使用、修改、分发与商用；须保留版权与许可声明，衍生作品不得向排除方再许可。它是 **source-available** 许可，不属于 OSI 认证的开源许可；完整条款见 [LICENSE](LICENSE)，上游模板见 [the-shop/mitnc](https://github.com/the-shop/mitnc)。
- **CI**：GitHub Actions 在 push / PR 时用 Node 24 运行全部后端测试（`node --test test/*.test.js`），配置见 [.github/workflows/ci.yml](.github/workflows/ci.yml)
- 第三方字体 Fraunces、Manrope 采用 SIL Open Font License 1.1，许可文本随仓库保存在 `web/fonts/`。

### Fork 与自部署提示

仓库当前 [wrangler.jsonc](wrangler.jsonc) 是为作者线上实例配置的，Fork 后请改成你自己的资源：

1. `database_id`：运行 `npm run cf -- d1 create subtrack`，把新 ID 填回 `d1_databases[0].database_id`。
2. `routes`：把 `subtrack.irin.im` 改成你的域名；`vars` 里的 `ACCESS_TEAM_DOMAIN` 和 `ACCESS_AUD` 换成你自己 Cloudflare Access 应用的值。
3. `npm run cf:login` 登录你自己的 Cloudflare 账号，再运行 `npm run db:migrate:remote`、（可选）设置 `OWNER_EMAIL` Secret，最后 `npm run deploy`。
4. 不要复制作者的 `.wrangler-auth/`、`.gh-auth/`、`.dev.vars` 或 `.dev.vars` 中任何真实密钥；它们均已 gitignore，各自运行登录/配置命令即可。

---

## 安全说明

- 线上全部流量通过自定义域名进入，并由 Cloudflare Access（`irin-auth.cloudflareaccess.com`）在边缘拦截未认证请求；`workers_dev` 已关闭。
- Worker 内部通过 Web Crypto 实时拉取 `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` 公钥，对 `Cf-Access-Jwt-Assertion` / `CF_Authorization` 做 RS256 验签，校验 `iss`、`aud`、有效期与可选的 `OWNER_EMAIL` 白名单，提供纵深防御。
- 退出登录统一跳转 `/cdn-cgi/access/logout`，由 Cloudflare Access 清除会话 Cookie。
- 所有 SQL 均为 prepared statement + 参数绑定。
- Cloudflare CLI OAuth 凭据仅保存在本机 `.wrangler-auth/`（已 gitignore、权限 700/600）；GitHub CLI 凭据保存在 `.gh-auth/`（同样已 gitignore、权限 700/600）。它们拥有账号权限，请勿提交、截图或分享这两个目录。

## 常见问题

**Q：部署后页面提示「服务尚未配置：缺少 ACCESS_TEAM_DOMAIN、ACCESS_AUD」？**
A：在 `wrangler.jsonc` 的 `vars`（或 Pages 项目环境变量）里填入你的 Cloudflare Access Team Domain 和 Application AUD，重新部署即可。

**Q：想修改允许登录的账号？**
A：在 Cloudflare Zero Trust → Access → Policies 修改绑定的授权策略；如果同时配置了 `OWNER_EMAIL` Secret，也记得用 `npm run cf -- secret put OWNER_EMAIL` 同步更新。

**Q：数据存在哪？怎么备份？**
A：存在 D1 里。界面右上角「导出 CSV」可以导出明细，`/api/export?format=json` 可以拿到完整备份；也可以直接用 `wrangler d1 export`。

**Q：能记录外币吗？**
A：目前支持人民币（CNY）与美元（USD）两种。美元记录会自动按当前汇率折算成人民币，并计入顶部「折合人民币 · 月成本」；历史遗留的其它币种记录仍可查看，但不计入合计，编辑时需改选为 CNY 或 USD。

**Q：汇率不准 / 我想按固定汇率算？**
A：点顶部主卡底部的汇率条打开汇率弹窗：可以点「立即刷新汇率」重新拉取实时值，或输入固定汇率保存（进入手动模式）。手动模式下不会自动更新，随时可以点「恢复自动更新」。如果弹性要求不高又希望永久固定，建议手动设置。

**Q：页面提示「缓存汇率 / 默认参考值」？**
A：说明 Worker 暂时连不上汇率接口（例如网络抖动）。系统会优先使用上次缓存的汇率并提示 stale，不会让页面报错；若从未成功获取过，则回退到 `USD_CNY_RATE` 或内置默认值 7.2。联网恢复后，缓存过期再次读取会自动重试，或在弹窗里点「重试获取实时汇率」。

**Q：到期日为什么和我想的不一样？**
A：到期日当天仍然可用，次日才算过期；按月/季/年按自然月推算，遇到月末会取当月最后一天。表单里会实时显示「预计到期」日期。
