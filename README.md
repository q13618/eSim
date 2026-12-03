# Nyquiste eSIM — MVP

最简版本，只有一条路径：

1. 全站访问密码
2. 邮箱验证码登录（通过 Resend 发信）
3. 新账户自带 $8.88 余额
4. 点「领取 eSIM」
5. 页面显示二维码和号码，同时发邮件通知

每张 eSIM 是美国号码 + 通话 + 数据，开通时自动设 100 MB 数据上限并开通语音。

## 运行

需要 Node.js 20 以上。

```bash
npm install
```

```bash
npm start
```

打开 http://localhost:3000 。不配置任何 key 时：访问密码是 `esim`，验证码打印在控制台，eSIM 是模拟的（不产生费用）。

```bash
npm test
```

## 部署到 Render

仓库里的 `render.yaml` 是一个 Blueprint：一个常驻的 Node 服务，加一块 1 GB 的持久磁盘存 SQLite 数据库。

1. 在 Render 控制台选 New → Blueprint，连接这个 GitHub 仓库并选择分支。
2. 按提示填三个变量：`SITE_PASSWORD`、`RESEND_API_KEY`、`TELNYX_API_KEY`。
3. 点 Apply，等部署完成。

持久磁盘需要付费实例，所以 Blueprint 用的是 Starter 档。不想付费的话，可以删掉 `render.yaml` 里的 `disk` 和 `DATABASE_URL`，把 `plan` 改成 `free`，再设置 `TURSO_DATABASE_URL` 和 `TURSO_AUTH_TOKEN` 用 Turso 的免费托管数据库；免费实例闲置后会休眠，第一次打开要等几十秒。

| 变量 | 说明 |
| --- | --- |
| `SITE_PASSWORD` | 访问密码。必填，不填则网站关闭 |
| `RESEND_API_KEY` | Resend 的 key |
| `TELNYX_API_KEY` | Telnyx 的 key。**填了之后每次领取都会真实购买一张 eSIM** |
| `MAIL_FROM` | 可选。默认 `Nyquiste eSIM <esim@sms.airppp.com>`，域名必须在 Resend 里验证通过 |
| `BASE_URL` | 可选。默认用 Render 分配的 `onrender.com` 地址；绑了自己的域名就填它（邮件里的二维码图片和链接用） |
| `START_BALANCE` / `ESIM_PRICE` | 可选。默认都是 8.88，所以每个账户正好能领一张 |
| `MAX_ESIMS` | 可选。全站最多发出的 eSIM 总数，默认 20，用来封顶 Telnyx 费用 |
| `DATA_LIMIT_MB` | 可选。每张 eSIM 每周期数据上限，默认 100 |

本地开发时数据存在 `data/store.db`，变量可以写在 `.env`（参考 `.env.example`）。

## 开通过程

点「领取 eSIM」后页面立刻返回并显示进度，开通在后台进行：扣余额 → 购买 eSIM（号码随之分配）→ 设数据上限 → 取激活码 → 开通语音 → 显示二维码并发邮件。页面自动刷新，通常不到一分钟。

- 刚买到的 eSIM 在 Telnyx 那边要处理几秒，期间的操作会被拒绝（422），程序会等待后重试。
- 其他错误会自动重试几次；仍然失败才显示「重试」按钮。重试从出错的那一步继续，不会重复扣费，也不会重复购买。
- 服务重启时，没开通完的 eSIM 会自动接着开通。
- 页面会显示通话是否已开通，以及 eSIM 是否已安装到设备上。

## 这个版本没有的

充值和付款、按量扣费、余额不足停机、通话和用量记录、管理后台。这些在上一个提交里有完整实现，需要时可以从 git 历史里取回。

## 代码

```
src/app.js      全部路由和页面
src/telnyx.js   Telnyx 客户端和本地模拟器
src/db.js       表结构（SQLite 文件）
src/server.js   入口
render.yaml     Render 部署配置
```
