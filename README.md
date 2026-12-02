# Cross-Border Commerce

面向跨境实物电商的本地开发项目。Next.js 店面连接 Vendure 的商品、订单和库存服务，Vendure Dashboard 提供后台入口，PostgreSQL 保存交易与任务记录。当前使用合成品牌、商品和市场，日常店面保持付款关闭。

## 本地启动

需要 Node.js 24.22.3、npm 11.19.1、Docker Engine 和 Docker Compose。验收脚本需要 Python 3，浏览器回归还需要 Chrome。macOS 可用 Colima 提供 Docker Engine，本机环境记录见 [P1 操作卡](docs/P1.md#环境与复跑)。

首次在项目根目录运行：

```sh
./scripts/start
./scripts/docker compose --profile dashboard up -d --wait dashboard
```

启动脚本会在首次运行时生成本机 `.env`、构建镜像、运行数据库迁移和种子，并启动本地服务。`.env.example` 仅列出配置结构；日常使用已有数据卷时保留其对应的 `.env`。

| 本地入口 | 用途 |
| --- | --- |
| [A 店面](http://atelier.localhost:4310/) | Alder Studio 服饰店面与购物车 |
| [B 店面](http://desk.localhost:4310/) | Form Desk 合成店面与渠道验证 |
| [Vendure Dashboard](http://127.0.0.1:4311/dashboard/) | 商品、库存及订单后台，登录步骤见 [M1-01 操作卡](docs/M1-01.md#dashboard-操作) |

店面按主机名选择渠道。使用上表里的完整地址；访问 `127.0.0.1:4310` 会看到 `Unknown storefront`。迁移容器显示 `Exited (0)` 时表示一次性迁移正常完成。

已有镜像和数据卷时，可直接启动并查看状态：

```sh
./scripts/docker compose --profile dashboard up -d --wait
./scripts/docker compose --profile dashboard ps -a
```

结束使用时运行 `./scripts/docker compose --profile dashboard stop`，保留数据库卷和本地配置。若源码已更新，重新运行 `./scripts/start` 构建镜像，再启动 Dashboard。

## 当前进度与付款方案

本地商城已完成 M1-01 至 M1-11 的功能验收。M1-12 提供买家处理中／订单确认页和按渠道隔离的原生后台订单查看。付款及退款采用 Vendure 原生记录和 Stripe 官方 SDK；项目负责把每次操作绑定到买家确认的报价或客服批准的退款申请。真实 Stripe 沙盒连接排在 M1-14A，付款与退款实测排在 M1-15。

从根目录完成下方的宿主机依赖安装后，可运行 `node tests/stripe-plugin-compatibility.cjs` 复查社区插件 2.0.0。首次从 npm 获取校验过的发布包，Stripe 请求全程使用内存测试数据。输出的 `PASS` 是已具备的能力，`GAP` 是复现的项目需求差异。[验证记录](docs/evidence/payment-architecture.md) · [实时签收表](ROADMAP.md)

## 验收和开发检查

当前交付验收见 [M1-12 订单确认操作卡](docs/M1-12.md) 与 [脱敏测试证据](docs/evidence/m1-12.txt)。从已构建镜像的项目根目录运行：

```sh
python3 -u tests/m1-12-order-result.py
```

脚本在独立 Compose 项目中模拟付款，结束后清理该次测试的容器和数据卷。成功标志为 `PASS M1-12 browser verification completed and temporary services were cleaned up`。

首次准备宿主机开发和检查时运行：

```sh
npm ci
npm ci --prefix apps/storefront
npm ci --prefix packages/contracts
npm run build
npm run lint
npm run typecheck
npm test
npm run codegen:check
```

已启动日常店面和 Dashboard 时，可运行 `npm run test:access` 核对渠道权限及付款开关，再运行 `npm run scan` 检查构件和日志。完整冷启动及迁移演练使用 `npm run test:foundation`。

## 项目结构和交接

| 路径 | 内容 |
| --- | --- |
| `apps/storefront/` | 店面、购物车、结账界面和服务端 Shop API 客户端 |
| `apps/commerce/` | Vendure API、Worker、迁移、合成数据和业务插件 |
| `packages/contracts/` | Shop 和 Admin GraphQL 操作与生成类型 |
| `tests/`、`docs/evidence/` | 自动化验收和脱敏测试证据 |

接手时先读 [AGENTS.md](AGENTS.md)、[PRD.md](PRD.md)、[ARCHITECTURE.md](ARCHITECTURE.md) 和 [ROADMAP.md](ROADMAP.md)。以 ROADMAP 的最新签收和授权为准，再按对应操作卡复跑。Stripe Sandbox 实际联调、外部账号和云资源各自沿用项目授权规则。
