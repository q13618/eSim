# Nyquiste eSIM Store

在线购买美国号码 eSIM 的原型：**美国号码 + 通话 + 数据，预付余额、按量扣费**。底层连接由 Telnyx 提供，本站负责店面、支付、开通编排、计费和用户自助。

## 运行

需要 Node.js 22.13 以上（使用内置的 `node:sqlite`，没有原生依赖）。

```bash
npm install
```

```bash
npm start
```

打开 http://localhost:3000 。不配置任何 key 时是**演示模式**：Telnyx 用内置模拟器，付款是一个按钮，邮件只记录不发送，整条流程都能走通。

- 后台：`/admin`（开发环境密码 `admin`）
- 演示模式下，登录链接会直接显示在登录页上
- 在后台的 SIM 详情页可以模拟数据用量、通话和新计费周期，用来观察扣费、达上限、停机和恢复

```bash
npm test
```

## 接入真实服务

复制 `.env.example` 为 `.env`，逐项填入即可，三个集成互相独立：

| 变量 | 作用 | 留空时 |
| --- | --- | --- |
| `TELNYX_API_KEY` | 真实购买和管理 eSIM | 内置模拟器 |
| `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET` | Stripe Checkout 收款 | 模拟付款页 |
| `RESEND_API_KEY`、`MAIL_FROM` | 通过 Resend 发邮件 | 只写入数据库 |
| `ADMIN_PASSWORD` | 后台密码 | 生产环境下后台禁用 |
| `BASE_URL` | 邮件链接、Stripe 回跳地址 | `http://localhost:3000` |

Stripe Webhook 地址为 `BASE_URL/webhooks/stripe`，订阅 `checkout.session.completed`。没有 Webhook 时，付款后的回跳页也会向 Stripe 核实并入账。

**只配 Telnyx、不配 Stripe 时**，模拟付款会真的购买 eSIM，所以此时模拟付款按钮仅对已登录后台的管理员有效。这个组合适合用来单独验证真实开通。

部署需要一个常驻进程和持久磁盘（SQLite 文件）。仓库带了 `Dockerfile`，数据目录是 `/data`。

## 流程

**购买与开通**：付款成功后入账，扣开通费，然后由一个可断点续跑的任务依次执行：

1. 购买 eSIM（带订单标签，重试时先按标签查找，不会重复购买）
2. 设置每周期 100 MB 数据上限
3. 获取激活码（二维码内容）
4. 开通语音
5. 等待号码分配
6. 生效并发送确认邮件

任何一步失败会自动退避重试；多次失败后任务进入「失败」，在后台「任务」页点重试会从失败的那一步继续。

**计费**：后台循环每 5 分钟（可配置）同步一次用量。

- 数据：读取 Telnyx 的本周期累计用量，对未计费的增量扣费
- 通话：读取话单，按整分钟计费，以话单 ID 去重
- 余额 ≤ 停机阈值：停用 SIM 并发邮件；充值后余额回正则自动恢复
- 余额低于提醒阈值：发一次余额不足邮件
- Telnyx 报告数据达上限：标记并发一次提醒邮件，下个周期自动恢复

金额全部以微美元整数存储。所有扣费和充值都写入 `ledger` 表，每条带上游成本，后台据此计算毛利。

## 已对照 Telnyx 核实的内容

以下路径和字段已对照 API reference，并用账户上现有的一张 eSIM 做过只读验证：

| 用途 | 接口 |
| --- | --- |
| 购买 eSIM | `POST /v2/actions/purchase/esims` |
| 数据上限 | `PATCH /v2/sim_cards/{id}`，`data_limit: {amount, unit}` |
| 激活码 | `GET /v2/sim_cards/{id}/activation_code` |
| 开通语音 | `POST /v2/sim_cards/{id}/actions/enable_voice`（异步） |
| 号码 | SIM 的 `msisdn` 字段；备用 `GET /v2/mobile_phone_numbers` 按 `sim_card_id` 匹配 |
| 数据用量 | SIM 的 `current_billing_period_consumed_data` |
| 话单 | `GET /v2/detail_records?filter[record_type]=sip-trunking`（含 `billed_sec`、`cost`） |
| 停机与恢复 | `POST /v2/sim_cards/{id}/actions/disable`、`/enable` |

账户上观测到的成本：数据 $0.078/MB，美国通话 $0.01/分钟。默认成本单价按此填写。

**尚未实测**：真实模式下的写操作（购买、设上限、开通语音、停用）没有实际调用过，因为会产生费用。第一次接入真实 key 时请先买一张验证。按标签查找 SIM 的过滤参数 `filter[tags][]` 也属于这一类。

## 默认值（都可在后台「费率与设置」修改）

| 项目 | 默认 |
| --- | --- |
| 开通费 | $5.00 |
| 数据售价 | $0.10 / MB |
| 通话售价（呼入呼出相同） | $0.03 / 分钟 |
| 月费 | $0（不收） |
| 充值档位 | $10 / $20 / $50 |
| 数据上限 | 100 MB / 周期 |
| 余额不足提醒 | 低于 $2.00 |
| 停机阈值 | 余额 ≤ $0 |
| 同步间隔 | 300 秒 |

## 已知限制

- 用量是轮询得到的，两次同步之间余额可能被扣成负数。数据侧的最大敞口受 100 MB 上限约束；通话侧没有上限，可以通过调高停机阈值来留出缓冲。
- 话单每次读取最近 3 天；服务停机超过 3 天会漏计这期间的通话。
- 登录链接和后台登录没有做频率限制以外的防护（登录链接每 5 分钟最多 5 条），上线前建议在反向代理层加限流。
- 没有退款和注销 SIM 的流程，需要时在 Telnyx 和 Stripe 后台手动处理，再用后台的「调整余额」记账。

## 目录

```
src/
  server.js, app.js     入口与路由装配
  db.js                 表结构、设置项
  payments.js           Stripe / 模拟付款，入账
  jobs.js               开通、停机、恢复任务
  billing.js            账本、用量同步、余额规则、毛利
  mailer.js             邮件模板与发送
  telnyx/               真实客户端与模拟器
  routes/               店面、账户、后台
  views/ui.js           页面布局与组件
public/style.css
test/flow.test.js
```
