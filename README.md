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

在浏览器打开[项目进度页](docs/project-progress.html)，可逐阶段查看交付内容、实际进度及待办条件。

M1-01 至 M1-14A 已由负责人验收。当前是 **M1-15**。无 Stripe 账户时，可在独立本地项目从店面提交付款、从 Dashboard 完成两次同额分退、退余款和另一单全退，并逐笔对账。真实 Stripe 托管付款、3DS 和外部退款记录仍待指定测试账户后验证。

从根目录完成下方的宿主机依赖安装后，可运行 `node tests/stripe-plugin-compatibility.cjs` 复查社区插件 2.0.0。首次从 npm 获取校验过的发布包，Stripe 请求全程使用内存测试数据。输出的 `PASS` 是已具备的能力，`GAP` 是复现的项目需求差异。[验证记录](docs/evidence/payment-architecture.md) · [实时签收表](ROADMAP.md)

## 验收和开发检查

M1-15 的启动步骤与验收矩阵见[操作卡](docs/M1-15.md)和[脱敏记录](docs/evidence/m1-15.txt)。在已构建当前版本镜像的项目根目录运行：

```sh
export PATH="$PWD/.local/tools/node_modules/.bin:$PATH"
python3 -u tests/m1-14a-stripe-sdk.py --m1-15
```

单独复核已签收的 M1-14A SDK 接线可运行同一命令并省略 `--m1-15`。[原验收记录](docs/M1-14A.md)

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

## Staging 预演与公开仓库安全

本仓库已配置脱敏的 GitHub Actions 镜像构建流水线（[`.github/workflows/build-staging-images.yml`](.github/workflows/build-staging-images.yml)）：仅在受控分支推送或手动触发时于云端构建 `linux/amd64` 镜像并推送至 `ghcr.io`，**不会自动唤醒或修改任何云服务器**，外部 Pull Request 亦无法触发或访问任何凭据。

- 本地 Staging 按需开机预览脚本（`scripts/staging/deploy.sh`、`stop.sh`、`status.sh`）、编排文件（`docker-compose.staging.yml`）、环境配置（`.env*`）及完整运维台账（`scripts/staging/README.md`）均已纳入 `.gitignore` 仅保存在本地，严禁提交到公开仓库。
- 公开仓库安全红线、GitHub Actions 权限加固规范及云端防超支操作准则见 [AGENTS.md](AGENTS.md#公开仓库安全与-staging-运维基线)。

## 项目结构和交接

| 路径 | 内容 |
| --- | --- |
| `apps/storefront/` | 店面、购物车、结账界面和服务端 Shop API 客户端 |
| `apps/commerce/` | Vendure API、Worker、迁移、合成数据和业务插件 |
| `packages/contracts/` | Shop 和 Admin GraphQL 操作与生成类型 |
| `tests/`、`docs/evidence/` | 自动化验收和脱敏测试证据 |

接手时先读 [AGENTS.md](AGENTS.md)、[PRD.md](PRD.md)、[ARCHITECTURE.md](ARCHITECTURE.md) 和 [ROADMAP.md](ROADMAP.md)。以 ROADMAP 的最新签收和授权为准，再按对应操作卡复跑。Stripe Sandbox 实际联调、外部账号和云资源各自沿用项目授权规则。
