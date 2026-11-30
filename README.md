# Nyquiste eSIM — MVP

最简版本，只有一条路径：

1. 全站访问密码
2. 邮箱验证码登录（通过 Resend 发信）
3. 新账户自带 $8.88 余额
4. 点「领取 eSIM」
5. 页面显示二维码和号码，同时发邮件通知

每张 eSIM 是美国号码 + 通话 + 数据，开通时自动设 100 MB 数据上限并开通语音。

## 运行

需要 Node.js 22.13 以上。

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

## 配置

复制 `.env.example` 为 `.env`：

| 变量 | 说明 |
| --- | --- |
| `SITE_PASSWORD` | 访问密码。生产环境必填，不填则网站关闭 |
| `RESEND_API_KEY` | Resend 的 key。留空则邮件只打印在控制台 |
| `MAIL_FROM` | 发件人，默认 `Nyquiste eSIM <esim@airppp.com>`，域名必须在 Resend 里验证通过 |
| `TELNYX_API_KEY` | Telnyx 的 key。**填了之后每次领取都会真实购买一张 eSIM** |
| `BASE_URL` | 网站的公开地址，邮件里的二维码图片和链接用它 |
| `START_BALANCE` / `ESIM_PRICE` | 默认都是 8.88，所以每个账户正好能领一张 |
| `MAX_ESIMS` | 全站最多发出的 eSIM 总数，默认 20，用来封顶 Telnyx 费用 |
| `DATA_LIMIT_MB` | 每张 eSIM 每周期数据上限，默认 100 |

部署需要一个常驻进程和持久磁盘（SQLite 文件），仓库带了 `Dockerfile`，数据目录是 `/data`。

## 开通过程

点「领取 eSIM」后，在同一个请求里依次：扣余额 → 购买 eSIM → 设数据上限 → 取激活码 → 开通语音 → 显示二维码并发邮件。号码由 Telnyx 稍后分配，页面会自动刷新直到显示出来。

中途任何一步失败，页面会显示「重试」，从出错的那一步继续，不会重复扣费，也不会重复购买。

## 这个版本没有的

充值和付款、按量扣费、余额不足停机、通话和用量记录、管理后台。这些在上一个提交里有完整实现，需要时可以从 git 历史里取回。

## 代码

```
src/app.js      全部路由和页面
src/telnyx.js   Telnyx 客户端和本地模拟器
src/db.js       SQLite 表结构
src/server.js   入口
```
