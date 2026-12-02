# 付款与退款复用评估及本地回归

2026-12-02 · Vendure 3.8.2 · stripe-node 23.2.0 · Node 24.22.3 · npm 11.19.1 · PostgreSQL 18.7 · Docker Compose 5.7.0。关联 R-04、R-05、R-06、R-14 及 AT-04、AT-05、AT-21、AT-27、AT-29。AT-27 本次只评估候选组件，项目退款工作流待开发。

## 社区插件的实测结果

运行 `node tests/stripe-plugin-compatibility.cjs`。该脚本使用 npm 获取社区插件 2.0.0，按固定 SHA-512 核对归档，然后调用发布包中的 Shop resolver、支付 handler、签名校验和回调控制器。测试替身提供 Vendure 订单存取和 Stripe HTTP 响应；插件与 stripe-node 的处理、请求参数和请求键使用发布代码。测试结束会清理临时目录，业务应用的依赖清单中无需安装此候选。发布源码对应 `470283aaa70f3ec038ef6fc7f3cf0dbf214575f0`。[发布元数据](https://registry.npmjs.org/@vendure-community%2fstripe-plugin/2.0.0) · [复跑脚本](../../tests/stripe-plugin-compatibility.cjs)

| 场景 | 本地观察 | 选型结果 |
| --- | --- | --- |
| 同一订单重试 | 两次发送 USD 4056 分，手工扣款，创建请求键相同。原始请求体验签成功，改动一个字节即被拒绝。 | 支持。直接沿用 Stripe 官方 SDK 的验签与支付接口。 |
| 相同总额的新报价 | 同一订单将邮编从 90001 改为 90002，两次请求仍使用相同的创建键。发布版的公开请求选项类型排除了自定义幂等键。 | 项目用报价版本及付款尝试区分两次授权。 |
| 扣款状态与通知 | 后台 handler 收到模拟 `processing` 时返回成功。向插件控制器两次投递签名成功通知时，已授权的付款仅执行一次结算。 | 支持成功通知重投；项目还需核实实收金额并在完全漏通知时主动查询。 |
| 授权过期 | 对已授权付款投递取消通知，控制器取消付款一次，未调用整单取消。插件文档明确由商家决定释库。 | 项目在确认未扣款后自动释库一次。 |
| 两次独立的 5 美元退款 | 两次都成功，模拟提供方有两个退款编号。两条 handler 结果均返回同一个原付款编号。 | 使用原生 Refund，并单独保存各自的外部退款编号。 |
| 一次申请在应用层重新提交 | 再次执行相同退款输入时，SDK 生成新的请求键；按请求键去重的模拟提供方产生第三笔退款。 | 由项目持久保存每次申请的操作键，同一申请恢复时复用该键。 |

组件用例中的 `GAP` 代表已复现的需求差异。插件包面向应用的入口注册整套付款路径。当前组装 Vendure 原生交易记录、Stripe 官方 SDK、现有报价和操作记录，只让一个处理者发起外部资金动作。源码核对与采用决定见 [A-03](../../ARCHITECTURE.md#arch-03)。[公开选项](https://github.com/vendurehq/community-plugins/blob/470283aaa70f3ec038ef6fc7f3cf0dbf214575f0/packages/stripe-plugin/src/types.ts#L20-L25) · [插件恢复说明](https://docs.vendure.io/current/community-plugins/stripe-plugin#manual-capture-authorize-then-capture) · [Stripe 请求幂等](https://docs.stripe.com/api/idempotent_requests)

## 已开发模块的回归

在项目根目录使用已安装的锁定依赖和本地 Docker。先运行 `./scripts/docker compose build migrate`，以本次源码重建 Commerce 镜像。以下集成脚本各自创建和清理独立的 Compose 数据库。

| 命令 | 本次实测 |
| --- | --- |
| `python3 -u tests/m1-03-backend.py tests/m1-04-backend.cjs` | 原生订单和报价均为 USD 40.56、75.12；另一个有舍入尾数的例子为 38.63。已加入购物车的商品改价后，超出数据库范围时拒绝报价，原购物车仍可读取。 |
| `python3 -u tests/m1-03-backend.py tests/m1-05-backend.cjs` | 重复确认只留一份快照；同额换址、旧版本、过期和并发编辑得到既定结果。 |
| `python3 -u tests/m1-06-inventory.py` | 两个会话争最后一件，只分配一次；重复释放、释放后移除商品、移除失败时恢复原车均通过。 |
| `python3 -u tests/m1-07-payment.py` | 并发创建只接受一次；同总额新版报价使用另一尝试；拒付、额外认证、中断和旧凭据通过。 |
| `python3 -u tests/m1-08-browser.py` | Chrome 验证换价、过期、拒付、额外认证及丢失响应后的恢复；刷新不会再确认付款。 |
| `python3 -u tests/m1-09-webhook.py` | 原始字节验签、并发重投、异常隔离、提交失败回 503、重启后保留收件箱通过。 |
| `python3 -u tests/m1-10-worker.py` | 实际 PostgreSQL 和 Vendure Worker 上，重复、乱序、漏通知及扣款后本地提交失败最终都只结算一次。另用数据库锁暂停提供方查询，同时获取订单锁成功；已知授权对象缺失且到期，进入核查、保留库存、零扣款。 |

工程验证包括 `npm run build`、`npm run lint`、`npm run typecheck`、`npm test`（19 项）、`npm run codegen:check`、`npm run test:access` 和 `npm run scan`。日常店面与后台入口均返回 HTTP 200，日常付款开关关闭。

## 恢复后的完整性与补验

恢复时对照了工作区、已结束的测试进程、最终镜像及测试日志。Commerce 镜像为 `sha256:399d40c20988fc54d38cae5dc1b59cfdf4e59b2484c2b335129c7a64200c2fd1`。日常 API、Worker 和独立模拟演示中的四个改动模块逐文件比较 SHA-256，均与本机编译产物一致。本次未引入数据库迁移或变更 Shop/Admin schema。

| 补验范围 | 执行入口 | 结果 |
| --- | --- | --- |
| 冷启动、旧库升级、重启恢复 | `npm run test:foundation`、`node tests/bootstrap.mjs` | 空库完整启动、并发迁移串行、旧订单与快照保留、队列恢复、环境与渠道检查通过。 |
| 两品牌、商品及后台 | `npm run test:browser`、`npm run test:m1-seed`、`npm run test:m1-dashboard`、`node tests/m1-02-browser.mjs`、`python3 -u tests/m1-02-catalogue.py` | 两次重复种子保留价格与库存；后台只读权限、移动端商品展示、跨站隔离、改价、下架均通过。种子写入使用独立测试库。 |
| 游客到报价确认和移除商品 | `python3 -u tests/m1-03-backend.py`、`python3 -u tests/m1-03-browser.py`；同一浏览器脚本分别传入 `tests/m1-04-browser.mjs`、`tests/m1-05-browser.mjs`、`tests/m1-06-remove-browser.mjs` | 新邮箱和已注册邮箱的游客流程、同额换址重确认、过期恢复、已释放商品移除及重新加购均通过。 |

A、B 店面、Dashboard 和独立模拟店面均返回 HTTP 200。补验创建的临时 Compose 环境已清理，本机保留日常服务和原有模拟演示。

本次本地回归的未通过项为零。真实 Stripe 测试卡、实际认证、回调投递、实扣和实退留待 M1-15；测试账号及退款范围须另行授权。既有依赖审计遗留仍按路线图跟踪。架构对齐与 M1-10 的签收状态见[路线图](../../ROADMAP.md)。
