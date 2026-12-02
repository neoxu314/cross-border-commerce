# ARCHITECTURE｜通用实物跨境电商基础设施

修订日期 2026-12-02 · 版本 1.5 · 本地 M1 架构对齐

需求见 [PRD.md](PRD.md)，任务与验证见 [ROADMAP.md](ROADMAP.md)，变更与授权见 [AGENTS.md](AGENTS.md)。各节说明目标设计。已落地的本地范围、组件验证和真实沙盒交付分别记录在路线图。

## 官方版本、许可和采用基线

下表按 2026-11-30 核验。当日 Vendure 稳定发布和 Core npm 发布标记均为 3.8.2。本次客户与身份设计依据下文引用的 v3.8.2 源码。P1 及 P2 安装前复核安全公告和包元数据，实测后记录锁文件、镜像摘要、运行时、构建工具及许可证。升级需重复相应验收。

| 组件 | 已核实的当前状态 | 采用与许可 |
| --- | --- | --- |
| Vendure | 当前稳定版 **3.8.2**。3.8 引入原生 MCP。 | Core、Dashboard、官方插件及未来 MCP 包锁定同一发布线。npm 包为 GPL-3.0-or-later。VCL 需单独签约。 [发布](https://github.com/vendurehq/vendure/releases/tag/v3.8.2) · [Core 元数据](https://registry.npmjs.org/@vendure%2fcore/3.8.2) · [MCP 包元数据](https://registry.npmjs.org/@vendure%2fmcp-plugin/3.8.2) · [发布版许可文本](https://github.com/vendurehq/vendure/blob/v3.8.2/LICENSE.md) · [许可说明](https://vendure.io/licensing) |
| Next.js | 当前稳定版 **16.4.6**。App Router 可自托管，Node.js 最低 20.9。 | 基线 16.4.6，锁定经过构建验证的 React/React DOM 版本；MIT。 [发布](https://github.com/vercel/next.js/releases/tag/v16.4.6) · [安装](https://nextjs.org/docs/app/getting-started/installation) · [许可证](https://github.com/vercel/next.js/blob/v16.4.6/license.md) |
| TypeScript / Node.js | TypeScript 当前稳定版 **7.0.2**。7.0 转为原生编译器实现，工具兼容需单独核查。Node 24 与 26 为 LTS。 | 从 Vendure 3.8.2 脚手架的编译器版本起步，保留装饰器与迁移运行所需行为。前台锁定通过代码生成、严格类型检查及构建的版本。7.0.2 通过兼容验证后可采用。Node 首选 **24.22.3 LTS**。TypeScript 为 Apache-2.0。 [TypeScript 发布](https://github.com/microsoft/TypeScript/releases/tag/v7.0.2) · [许可证](https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt) · [Node 版本表](https://nodejs.org/en/about/previous-releases) |
| PostgreSQL | 上游 **19.0** 为最新稳定大版本，18 分支当前 **18.7**。Cloud SQL 官方表支持 18。 | 本地选 **18.7**，未来 Cloud SQL 保持 18 主版本，按托管方实际小版本重跑迁移及恢复。PostgreSQL License。 [上游版本表](https://www.postgresql.org/support/versioning/) · [许可证](https://www.postgresql.org/about/licence/) · [Cloud SQL 版本](https://docs.cloud.google.com/sql/docs/postgres/db-versions) |
| Docker Compose | 当前稳定版 **5.8.1**，通过 `docker compose` 使用。 | 采用 Compose Specification，P1 锁定验收机版本。Compose CLI 为 Apache-2.0，Docker Desktop 使用独立订阅条款。 [发布](https://github.com/docker/compose/releases/tag/v5.8.1) · [许可证](https://github.com/docker/compose/blob/main/LICENSE) · [Desktop 条款](https://docs.docker.com/subscription-billing/desktop-license/) |
| Stripe | 社区插件 **`@vendure-community/stripe-plugin@2.0.0`**。其包元数据声明 Vendure Core **^3.6.0-0**、SDK **^23.0.0**。当前 Node SDK **23.2.0**，其默认请求 API 版本为 **2026-11-18.endive**。 | 已用发布包做本地组件对比。M1 采用 Vendure 原生支付服务和 Stripe 官方 SDK，由单一受控入口关联报价、库存和退款申请。社区插件 2.0.0 的覆盖项、阻断项和复评条件见 A-03。插件 GPL-3.0-or-later，SDK MIT，Stripe 服务适用账户条款。P2 锁定、验收并记录实际 SDK 和 Webhook API 版本。 [插件元数据](https://registry.npmjs.org/@vendure-community%2fstripe-plugin/2.0.0) · [迁移说明](https://vendure.io/blog/vendure-core-v3-6-release) · [SDK 发布](https://github.com/stripe/stripe-node/releases/tag/v23.2.0) · [SDK 变更记录](https://raw.githubusercontent.com/stripe/stripe-node/v23.2.0/CHANGELOG.md) · [SDK 许可证](https://github.com/stripe/stripe-node/blob/master/LICENSE) · [Sandbox](https://docs.stripe.com/testing-use-cases) · [服务条款](https://stripe.com/legal/ssa) |
| Google Cloud / Cloudflare | 托管服务以资源能力和账号所在地条款为准。 | 未来使用 Cloud Run、Cloud SQL 及 Cloudflare。记录实际区域、功能、配额和计划，收费服务另行授权。 [Cloud Run 资源](https://docs.cloud.google.com/run/docs/resource-model) · [Google Cloud 条款](https://cloud.google.com/terms) · [Cloudflare 条款](https://www.cloudflare.com/terms/) |

Vendure 官方许可说明分别讨论自托管、向第三方交付和插件例外。首次对外分发源代码、镜像、Dashboard 构件或交付客户前，列出逐项组件、来源、版本、通知和对应源代码义务，由负责人审核 TBD-09。单独分发的自研插件逐项核对例外条件。前台仅通过 Shop API 使用 Vendure；商业版能力和支持合约单独确认。 [Vendure 许可说明](https://vendure.io/licensing) · [插件例外条文](https://github.com/vendurehq/vendure/blob/v3.8.2/license/plugin-exception.txt)

<a id="arch-01"></a>

## A-01｜系统边界、品牌与语言

```mermaid
flowchart LR
  B["A 站买家"] --> S["Next.js 店面：按受信域名选模板"]
  B2["B 站买家（P2 后段）"] --> S
  S -->|"服务端 Shop GraphQL"| V["Vendure API"]
  O["授权运营人员"] --> D["Vendure Dashboard"]
  D -->|"受限 Admin GraphQL"| V
  B -->|"Stripe.js 发送卡数据"| P["Stripe Sandbox"]
  P -->|"签名事件"| V
  V --> Q["市场与共享报价插件"]
  Q --> A["FX、税关及运输适配"]
  V --> E["履约与订单经济插件"]
  W --> E
  V -. "获准后接入" .-> G["OPC／外部 Agent 适配"]
  V --> DB[("PostgreSQL")]
  W["Vendure Worker"] --> DB
  W --> M["本地邮件预览"]
  V --> AS["持久化商品素材"]
```

- 单仓库包含店面、Vendure 应用（API、Worker、Dashboard）及小范围插件。店面归 `apps/storefront/`，API、Worker、策略和插件归 `apps/commerce/`，按 Shop/Admin 分开的生成类型归 `packages/contracts/`，跨端验收归 `tests/`。共享包只放运行时解耦的协议定义，数据库由 Vendure 独占。
- 按服务端受信主机配置解析门店、Vendure Channel、语言、币种及主题。拒绝未知主机。由店面服务端附加 Vendure Channel header，忽略浏览器自带的渠道、未经验证的币种及订单金额。仅从可信代理接收转发头。
- Vendure 默认 Channel 含全部相关实体。店面显式使用专用销售 Channel，后台角色按 Channel 配置。只有授权平台管理员可访问全局默认 Channel。P1 用第二个合成销售 Channel 测隔离，P2 后段将它绑定到 B 站的本地测试域名，和 A 站同时走完整购物流程。多个品牌可用渠道配置。独立商户、法域或安全边界需要重新评估分库、分实例和独立管理权。
- 默认客户语言 `en`，主测试币种 `USD`，另配模拟币种。Channel 管理店面、SKU 和角色范围。Market 在 Channel 内管理目的国／地区和销售条件，无需为每个市场建站。Market、语言、币种、税区和配送区独立配置并相互验证。金额由服务端用最小单位计算，店面用 Intl 格式化。 [Vendure Channels](https://docs.vendure.io/current/framework/core-concepts/channels)

### 新增一个品牌站需要改什么

P1 在同一 Next.js 应用内建立店面配置。M1 用 A 站和通用模板跑通交易。P2 后段新增 B 站配置及需要的展示组件，复用同一份店面构建、同一套 Vendure API、Worker 与 PostgreSQL。日后如品牌需要独立发布前端，可部署另一套实现相同 Shop API 契约的店面；现阶段只验证同应用多域名方案。

| 改动位置 | 输入与职责 | 添加 B 的例子 |
| --- | --- | --- |
| 站点配置与内容 | 以稳定站点 ID 绑定受信主机、品牌、销售 Channel 引用、已注册模板、导航、页面元数据、公开素材和支持的语言/币种。服务端私有配置保存渠道连接信息。品牌与市场分别建模；站点配置不能授予市场、币种或支付资格。 | A 和 B 各用一个仅指向本机的域名。B 配置独立导航和模板，复用已批准的沙盒组合；B 的渠道资格另行校验。 |
| 页面模板与品类属性 | 各模板从同一份公开的商品、可售规格、集合及允许展示的属性读取数据。优先复用 Vendure Collection、Facet、ProductOptionGroup 与变体；需要的展示属性再做类型化扩展。只读描述与实际可购买规格分开。缺可选属性时省略相应区块。 | A 用颜色/尺码选择具体 SKU，并显示尺码表；B 用尺寸、材质、兼容型号组织详情。两者可选不同首页区块、列表筛选和详情布局。 |
| Vendure 与共用前端交易入口 | Dashboard 或可重跑的测试种子分配商品、渠道价、可售库存来源、许可市场和路线。店面购物车、账号、报价、支付及订单客户端共用。品类确有新的运输或合规约束时，先在相应服务端策略中实现，并由模板展示结果。 | 两站各有专属商品；只有显式分配到两渠道的 SKU 才共享商品。若共享库存池，扣减同一份真实库存；独立池按来源分配，不克隆库存余额。 |

服务端对配置做启动或发布前校验：主机唯一、渠道存在、模板在注册表、必要素材与默认值齐全。未知主机和无效绑定拒绝服务，不能回落到另一个品牌。浏览器持有仅本主机的会话 Cookie，账号、购物车及订单均复核站点和所属 Channel。公共缓存把站点、模板/内容版本纳入已有缓存键。在原生订单及报价快照中保留发起站点与销售 Channel 的稳定引用。订单可同时关联默认 Channel，不能取渠道列表首项来推断品牌。邮件品牌、订单链接及付款返回地址按原始站点的受信配置生成，Webhook 通过原支付尝试回查同一来源。一个站点停用新结账后，既有订单的查询、退款、回调与对账仍按原绑定处理。 [Vendure Channels](https://docs.vendure.io/current/framework/core-concepts/channels) · [Shop API 连接](https://docs.vendure.io/current/framework/storefront/connect-api)

**本地复建步骤。** 从运行 A 的干净测试环境出发，① 准备 B 的配置、模板和指向本机的域名映射 ② 用幂等种子准备 B 的 Channel、商品分配、库存来源及测试政策 ③ 校验所有引用后在同一店面进程启用 B ④ 按 AT-37 双站购物并复查 A。种子重复执行时保留原商品、订单和凭据，不能覆盖其他品牌配置。验收回执附配置/模板/种子文件清单、确切操作、实际用时及回退步骤。回退先关闭 B 的新交易，再按需要下线其展示入口，保留原订单的受控售后通道。

**客户的品牌边界。** 服务端把受信站点映射到品牌与专用销售 Channel。注册身份可复用原生 User；订单、个人资料、地址、营销同意、售后和隐私申请按品牌授权。Vendure 的 Customer 可属于多个 Channel，地址按 Customer 关联；CustomerChannelAssignmentStrategy 控制自动加入 Channel，单独返回 false 不会拦截请求。对未授权品牌禁自动加入，并在认证、注册、结账及所有读写同时核验品牌成员关系、对象归属和字段范围。新品牌默认从空资料视图开始，账号邮箱相同不能带出其他站的资料。首个拟运营品牌为一个，本地 A、B 两站均只使用合成数据及专用销售 Channel。 [Channel 策略](https://docs.vendure.io/current/framework/reference/typescript-api/auth/customer-channel-assignment-strategy) · [原生 Customer 模型](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/entity/customer/customer.entity.ts)

未来启用品牌共享时保存授权人、源/目标品牌、字段、目的、依据、到期和撤销记录。共享地址须有逐地址的品牌授权；原生 Customer.addresses 会按客户返回地址，不能直接暴露给其他品牌。保护列表、嵌套查询、修改、导出及缓存；在锁定版本不能可靠隔离原生访问时，关闭相关路径或分实例，先通过 AT-35 再开放第二站。撤销即时停止后续访问和同步，已合法保留的履约记录按各自义务处理。

<a id="arch-02"></a>

## A-02｜目录、结账、客户账户与后台

| 职责 | 复用及项目实现 |
| --- | --- |
| 商品 | 复用 Product、ProductVariant、Asset、Facet、Collection 和 DefaultSearchPlugin。店面使用 Shop API。资源与索引需遵守 Channel 和上架状态。 |
| 定价与库存 | 复用 Channel Price、税率、Zone、促销、StockLocation 和 Vendure 库存策略。以变体为库存粒度。按 A-07 至 A-09 解析市场价、报价、税关和物流；前端不得自行换算。 |
| 购物车与订单 | 复用 active order、配送方法、订单流程及原生状态转换。同一交易编排服务校验市场与报价后调用公开订单入口。店面展示领域错误并提示确认新总额。库存分配释放与多来源并发由集成测试验证。 |
| 客户、运营和邮件 | 复用 Dashboard、管理员角色、客户、订单、履约和退款服务。通过 A-09 模拟履约及测试号，通过 A-10 的受限后台页展示预计利润和对账。EmailPlugin 使用本地落盘预览或等效本地收件箱。订单通知只在相应状态提交后投递一次；验证码、查单及隐私通知按各自已提交的请求投递。各用途使用独立模板，本地仅收件箱预览。 |
| 主题 | 共享可访问的交互组件，站点配置选择品牌样式和页面模板。首页、集合、详情可用不同布局与品类区块；购物车和结账可调整呈现，金额、库存、订单归属及状态沿用受控交易入口。素材按品牌检查类型、大小和公开范围。 |
| API 与会话 | 按实际 Shop/Admin GraphQL schema 生成类型。买家经同站服务端层使用 Shop API。结账与确认以会话及订单所有权校验。状态写入校验来源与会话，凭据服务端持有。Cookie 使用 HttpOnly、适当 SameSite 及 HTTPS 环境的 Secure。 |
| 缓存 | 本地首版仅缓存不可变公共素材，并验证匿名目录键隔离。共享目录 CDN 缓存延后。目录键含主机／Channel、Market、语言、币种、配置版本及查询。Admin、鉴权、个人中心、验证码、查单链接、隐私下载、购物车、订单、结账、回调和 MCP 绕过共享缓存，私有响应使用 `private, no-store`。 |

**Shop/Admin 边界。** Shop 与 Admin 分别生成 schema、类型及服务端客户端。店面构建只能导入 Shop 类型，不持有 Admin token。项目插件用 VendurePlugin 的 shopApiExtensions、adminApiExtensions 分别注册，复用共享领域服务；Admin resolver 校验角色权限、Channel 及目标对象。成本、供应商、申报凭据与利润的自定义字段设 public: false，另以受限 Admin 输出及字段权限控制运营角色。Shop 不暴露原始内部实体。Dashboard 管理入口与任何内部任务同样检查调用者。会话变更请求验证来源及防跨站请求，店面只转发允许的操作与字段。

**游客订单。** Vendure 默认按订单码访问的匿名时窗为 2 小时。M1-11 用自定义 `OrderByCodeAccessStrategy`，从付款尝试复用下单前绑定的原生会话、销售 Channel 和订单关系。已下单且有对应的原生付款、与本品牌匹配、原生匿名会话在数据库仍有效时，原会话可在下单后 24 小时内查看摘要；加入新购物车不影响旧单查阅。订单码仅用于定位。原生 `orderByCode` 仅允许订单号、状态、币种、含税总额和下单时间，别名和片段走同一校验。支付状态接口也校验数据库中的会话时效和撤销记录，防止命中旧会话缓存。失效、另一会话、另一 Channel 或查无此单均拒绝访问。登录顾客的本人订单能力及跨会话查单按后续卡交付，均需同品牌和所有权校验。 [策略源码](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/config/order/order-by-code-access-strategy.ts) · [Shop schema](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/api/schema/shop-api/shop.api.graphql)

**订单确认与处理中页。** M1-12 的 `/checkout/result/[attemptId]` 只接受读取请求。地址中的随机付款尝试编号用于查找，服务端以原店面和有效匿名会话校验归属。付款尚未入账时显示处理中；只有 Worker 已核实实收并完成 Vendure 结算，且原生订单摘要的状态和金额匹配时显示确认。原会话可以重新打开该地址，结账页也为最近的已结算订单提供链接。刷新查状态，与提交付款分开。后台复用 Vendure 的订单列表和详情，使用销售 Channel 的 `ReadOrder` 角色。

### Customer、身份认证与购物车

| 环节 | 原生机制与项目边界 |
| --- | --- |
| 游客结账（M1） | AnonymousSession 保存活跃购物车；收件所需的 Guest Customer 不创建 User。下单时收集交易邮箱与收货信息。DefaultGuestCheckoutStrategy 默认拒绝已注册邮箱的游客；直接放开会经 createOrUpdate 按邮箱更新原客户。实现窄范围 GuestCheckoutStrategy：为每个游客订单复用一个独立、无 User 的原生 Customer，以服务端生成的唯一不可投递内部地址作其技术标识。此标识按环境/品牌/订单幂等生成并保留专用域，公众不可登记或认领；初期普通商品无需实名客户账号。真实订单联系邮箱加密、受限保存并按品牌建带密钥的检索摘要；订单及邮件服务从该单授权联系资料取值。禁止向内部地址发信，禁止把游客输入写入已注册 Customer／地址簿。幂等重试返回同一游客 Customer。默认订单邮件从本单联系信息取收件人；另行验证送货通知和 Stripe 收据配置，用途与收件人不符时关闭对应自动通知。原生 Shop 的客户字段、订单邮件、Dashboard、导出及消费者 Agent 各自使用最少视图，不能泄露技术标识或旁人的联系资料。 |
| 可选邮箱验证码登录（P2 后段） | 复用 Customer、User、AuthenticatedSession、Shop authenticate 与 authOptions.shopAuthenticationStrategy。项目策略负责投递/核验一次性验证码；仅在验证成功、通过品牌授权且同意建户或已存在有效账户后，调用经检查的公开认证服务建立／取得同一用户，再由 Vendure 建会话。这里的 OTP 是每次登录的凭证。原生注册验证、密码重置和 Admin 登录独立配置；OTP-only 阶段在后端关闭未获准的原生注册、密码登录、验证及重置等替代入口。 |
| 未来认证提供方 | 邮箱密码采用原生 NativeAuthenticationStrategy。Google、Apple 各实现独立 AuthenticationStrategy，按 OpenID Connect 的 issuer＋subject 识别身份；验证签名、受众、有效期、state／nonce，按客户端采用授权码与 PKCE。已登录用户需重新验证并明确绑定；不能凭同邮箱、未验证邮箱或 Apple 隐藏邮箱自动并户。ExternalAuthenticationService 的查找与创建行为分别校验品牌许可，禁止通过跨 Channel 的邮箱匹配自动授予成员关系。真实供应商参数、条款及启用时点 TBD。 [Google 身份令牌](https://developers.google.com/identity/openid-connect/openid-connect) · [Apple 身份验证](https://developer.apple.com/documentation/signinwithapple/verifying-a-user) |
| 登录合并匿名购物车 | 复用 SessionService 创建已认证会话时的 OrderService.mergeOrders 及 orderOptions.mergeStrategy。两个可编辑车仅在同一品牌、Channel、相容市场/币种且属于本次会话和已验证账户时合并。首版同规格、同自定义选项取游客数量，不重复相加；不同项保留，库存不足显示差异。以源车、目标车及修订做幂等，轮换会话、撤销旧写权限，重算优惠、运费、税、库存，作废旧报价，要求重新确认。 |
| 已填联系资料／已发起付款 | 锁定版对已关联 Customer 的 guestOrder 可跳过合并；先保存订单级联系草稿，推迟到游客明确继续结账才绑定 Guest Customer。若已绑定而仍可编辑，经原会话所有权校验，仅将买家确认的商品及选项经原生加购/调整服务幂等转入同品牌新车；不转地址、单据或付款关联。支付进行中、已下单、跨币种/市场或发现来源归属不明时停止合并并说明选择；保留旧单查询/恢复入口，等待旧支付终态。合并前同时检查账户已有车，防止原生登录流程先行处置冻结订单。 |

[游客结账默认策略](https://docs.vendure.io/current/framework/reference/typescript-api/orders/default-guest-checkout-strategy) · [用户及客户模型](https://docs.vendure.io/current/framework/core-concepts/user-management) · [认证扩展](https://docs.vendure.io/current/framework/core-concepts/auth) · [外部认证服务源码](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/service/helpers/external-authentication/external-authentication.service.ts) · [合并策略](https://docs.vendure.io/current/framework/reference/typescript-api/orders/merge-strategies) · [订单合并源码](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/service/services/order.service.ts#L2232-L2242)

**验证码与邮件链接。** 分开登录、单单查阅、订单认领、订阅确认与隐私操作，凭据绑定品牌、用途、预期邮箱摘要、挑战 ID，以及需要的订单或登录会话。OTP 由密码学安全随机源产生，只存带服务端密钥的校验摘要；成功核验、扣减错误预算、消费或使旧挑战失效须原子执行。只读查单链接使用至少 128 位熵的不透明随机数、存摘要，单次兑换为短时限单只读会话。邮件只指向受信站点；打开 GET 只显示确认页，明确 POST 后才原子消费，防止预览器误用。兑换后清理 URL；使用 no-store、no-referrer，页面不加载第三方追踪；验证码、链接秘密与新会话凭据均不进入日志、分析或 Agent。测试邮件只进合成收件箱，生产邮件配置待审批。

本地验收参数为 OTP 6 位、5 分钟、每次挑战最多 5 次错误；重发间隔至少 60 秒，重发使旧码失效且不能重置整体失败预算。发送与验证同时按品牌、邮箱摘要、来源/IP、会话和全局配额实施跨实例原子限流；短时冷却、超限审计、合成时钟验证，禁止永久锁死账号。查单链接验收有效期 15 分钟；提交、兑换、撤销和并发重放均有测试。已注册、未知、禁用邮箱和不存在的订单收到一致的公开状态、文案与可比响应时间；异步投递，禁止用响应字段或差别限流披露账户。正式阈值按风险及投递能力复核（TBD-10）。

**跨会话查单和历史认领。** 购后可在原购买会话内选择验证本单邮箱；验证码只核实该单联系渠道，不创建账户，也不影响成交。向买家展示可保存的高熵订单恢复凭据时只在原会话显示，服务端存摘要，禁止与查单链接放在同一邮件。换设备时只向订单原始联系渠道投递，禁止由查询人临时改收件地址。原订单联系邮箱已在购后独立核验时可兑换订单专属只读凭证；未核验或有冲突时，还须证明拥有原购买会话、结账时单独交给买家的恢复凭证，或经受限人工核验。旧订单没有这些证据时走人工，统一反馈且不公开列表。游客只读摘要不含完整地址或支付资料。对跨设备查单只放行受限摘要查询；邮件链接不赋予原生 orderByCode 整个 Order 的读取权。认领另需有效的已认证会话、近期验证的相同邮箱、同品牌及逐单认领证明和本人确认。可用原购买会话、原单恢复凭据，或对已独立核验的原联系渠道发送专用认领挑战；不能把只读访问兑换为认领权限。事务中锁订单、验证未归属其他账户，核对目标 Customer 具备订单要求的渠道关系后调用 OrderService.updateOrderCustomer（缺成员资格时拒绝并记录，不自动扩权），记录最小审计并限制每单唯一成功归属；切勿批量迁移地址、合并 Customer 或改订单价格、支付与履约快照。更新后同步撤销旧查单/认领凭据与游客授权，清理缓存。历史多笔按同一规则逐单处理并可安全重试。 [Shop schema](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/api/schema/shop-api/shop.api.graphql) · [订单客户变更](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/service/services/order.service.ts#L562-L600)

**个人中心。** 前台组合经授权的原生客户资料、订单列表及地址增改删，展示 A-09 的本人运单摘要和售后状态。保留品牌/所有权校验，站点直达及嵌套 Shop 查询也必须受保护。薄层插件只管理原生能力缺口：单笔售后申请、验证码与订单访问凭证、同意事件、隐私请求及处理记录。客户提交行、数量、理由后获得请求编号；运营校验资格/剩余数量并审核。请求重复提交只产生一件，审批后由 A-03 已授权退款路径或 A-09 逆向物流执行。只读邮件链接不能请求退款；游客申请另行核验该订单与用途。 [Shop 顾客接口](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/api/resolvers/shop/shop-customer.resolver.ts)

**营销同意与隐私请求。** 营销初始未订阅，记录品牌、目的、渠道、告知版本、来源、时间及订阅/撤回；游客订阅先确认邮箱。撤回可免账户登录且仅影响营销，发送时重验同意、抑制已退订的待发任务。个人中心和经核验的游客入口可申请导出/删除，需近期身份验证、确定品牌和资料范围。状态含已接收、核验、处理中、部分保留/完成或驳回。审核人的操作按 A-05 授权；导出限本人的获准字段，临时加密文件通过短时一次提取并清理，避免邮件明文附件。删除逐类执行删除/匿名化、撤销会话与消费者授权；依法或因争议需保留的交易、税关、支付与审计资料限制访问，记录依据和复查日，解除保留后续办。恢复备份时重施删除/抑制记录，核验下游处理结果后向本人说明。具体法域和期限列 TBD-10，P1–P3 只用合成数据。

核心读写走原生服务以及受支持的策略、事件和插件扩展。禁止前台复制定价、税费、库存和订单状态机，禁止通过 SQL 绕过核心业务规则。 [Shop API 结账](https://docs.vendure.io/current/framework/storefront/checkout-flow) · [库存策略](https://docs.vendure.io/current/framework/core-concepts/stock-control) · [Dashboard 导航](https://docs.vendure.io/current/framework/reference/dashboard/extensions-api/navigation)

<a id="arch-07"></a>

## A-07｜全球定价、市场策略与订单报价

**原生边界。** 复用 Channels、Currencies、Zones、Tax Categories、Tax Rates、原生促销和 Order。通过 `OrderItemPriceCalculationStrategy` 接入已解析价格，按地址选税区，由 `TaxLineCalculationStrategy` 和 ShippingMethod 对接受控计算结果。原生机制表达渠道价、税率、含税设置及订单合计。市场策略、汇率、到岸报价、费项合并、确认快照和开卖门禁由自定义插件实现。通过公开 VendurePlugin、可配置策略、领域服务及持久作业实现，同一 API/Worker 进程组按职责装配，M1 只装配需要的服务。P1/P2 验证锁定版的 `RequestContext`、切换币种及活动订单重建规则，防止购物车残留旧市场金额。 [币种与金额](https://docs.vendure.io/current/framework/core-concepts/currency) · [原生税费策略](https://docs.vendure.io/current/framework/core-concepts/taxes) · [Shop API](https://docs.vendure.io/current/framework/storefront/connect-api)

**当前 M1 的金额来源。** 单 SKU 的商品行、税额、运费和应付总额使用 Vendure 原生订单结果。报价检查实际采用的价格、税项和配送方式是否符合合成市场配置。旧购物车使用 Vendure 重新计价并核对，测试以固定金额独立验算。扩展到关税或物流供应商时，每种费项指定一个计算来源和一个计入位置，快照保存顾客确认时的版本及责任。

**目录与订单同价。** 请求的 languageCode 必须属于该渠道可用语言，优先取翻译，缺失按渠道默认语言回退。目录和下单共同调用市场定价规则。ProductVariantPriceSelectionStrategy 只从已有的渠道币种价中选择；无法用原生价行表达的市场固定价／FX 由 QuoteService 提供目录展示价，经 OrderItemPriceCalculationStrategy 应用到订单行，保留含税标志并核对原生总额。不要把同一渠道币种的不同国家价格覆盖写回同一原生价行。默认搜索索引可能只有渠道参考价：不能表达当前市场时，列表只显示明确标注的参考价或批量取得区域价，并禁用会误导的价格排序／筛选。索引和前端显示均不得授权付款。按锁定 Shop schema 的 setCurrencyCodeForOrder 更改受支持的活动订单币种，重算所有行、促销和运费，作废旧报价。仅支持报价的币种无法无损落原生订单时，保留原车并返回独立预览；付款前须重新选择合格币种并确认。地址驱动 TaxZoneStrategy 选区；任何默认回退区必须有匹配证据才能生成最终报价。 [多语言](https://docs.vendure.io/current/framework/core-concepts/language) · [Shop schema](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/api/schema/shop-api/shop.api.graphql)

| 领域／接口 | 边界 |
| --- | --- |
| `MarketContext` | 环境、受信主机／Channel、市场、语言、推荐与已选目的地、地址摘要、币种、政策版本。IP 仅提供粗粒度建议，可被手动设置覆盖。最终按实际收货地址解析，不信任客户端传入身份或最终税费。 |
| `MarketPolicy` | 国家／地区、币种、SKU 规则、含税展示、税区、路线、进口费用责任、支付方式、有效期和批准证据。状态为 `browseOnly`、`sandboxEnabled` 或 `liveEnabled`。按销售 Channel 和市场保存生效政策。站点开放状态、环境、市场、商品、路线须共同合格，停用 B 的收款不修改 A 的市场政策。维护报价允许币种及独立收款允许清单（环境、账号、市场、币种、支付方式、证据版本）；Sandbox 批准不会继承到 live。无配置时仅浏览。关闭、撤销或证据过期立即停止新尝试，保留既有订单的对账及售后。 |
| `PricingProvider`、`ExchangeRateProvider` | 固定市场币种价优先。仅在市场允许时从已批准基价按有效 FX 生成价格，记录货币对、来源、取值与过期时间、版本、舍入和加价规则。P2 用固定 Mock FX，正式规则见 TBD-03。 |
| `QuoteService` | 店面、后台预览、OPC、消费者 Agent 及协议适配调用同一服务。外部字段只含可销售价格、费用、状态及 ETA。采购价、贡献利润、供应商原始数据及内控备注只给受限内部角色。 |
| `Quote`、`OrderPriceSnapshot` | Quote 绑定会话／活跃订单、购物车修订、SKU 数量、地址摘要、币种、FX、折扣、路线、责任条款、费用行及确认时刻。下单快照保留版本、计算依据、来源与规则、舍入分摊、金额、币种、时效、订单与支付关联，仅受限读取。避免复制完整地址。历史快照保持不变，退款及实际成本追加记录。 |

### 计算、确认和支付

1. 商品页在没有足够地址时给区域参考价，注明税费和进口费用状态。购物车以已知邮编、商品数量、运费方式、促销及订单金额估算。结账用完整真实地址及选定路线计算。任一影响报价的改变或超期触发重算，金额、责任或履约条件变化须重新由买家确认。
2. 计算先选固定市场价或换币价，依据 Vendure 促销分摊折扣，同时按库存来源、包装和地址取得运费；再依据市场策略确定交易税及进口税各自的税基，必要时纳入运费、已核实关税或折扣。海关申报价值单独取批准依据。税种之间有依赖时按经审核的先后顺序，或使用能够分项确认税基的组合报价。计算无法收敛或覆盖不明时保持待确认。归一 SKU 价、优惠、运费和税关费用。每个费项有唯一结账位置：含于商品价、计入税行、计入运费、单列费用、商家吸收或买家交货另付。已包含部分只作价格分解，不重复相加。DAP 到付不进入结账应付。P2 用锁定版核实非税独立费用的服务端入口和税基、退款、GraphQL、Stripe 一致性。不可正确表达的组合保持关闭，禁止前端另加、误记为消费税或维护平行账单。
3. 买家确认服务端签发的报价版本。服务端复核会话、市场／环境、完整地址、订单修订、时效、金额、币种、路线、费用和可用库存；M1 使用具备成本依据的固定测试政策，P2 后段同时执行 T-29 可配置利润门禁。过期须重新报价，实质变更须本人再次确认。冻结不可变订单价格快照，以稳定的付款尝试关联 Stripe 与 Vendure。冻结后拒绝并发编辑；要改车，先按 A-03 化解旧尝试的资金与库存状态。只读查询及已有资金事实的入账不受报价过期影响。
4. 金额转换契约见下表。汇率用精确十进制或有理数，记录尺度、舍入规则与确定性分摊的尾差。所有行、税、运费和折扣按同一规则汇总，对负值、数量、溢出及不能精确表示的转换显式拒绝。跨币种报表使用已记录的 FX。 [Vendure 默认金额策略](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/config/entity/default-money-strategy.ts) · [Stripe 币种规则](https://docs.stripe.com/currencies)
5. M1 仅在同一订单、同一修订内复用报价。P2 后段用进程内并发合并与有界 TTL 验 AT-23；个性化键含环境、Channel、市场、会话／订单、完整归一收货地址的服务端 HMAC、SKU/量、路线、促销、币种及全部输入/规则版本。不可仅按邮编跨用户复用；响应 no-store，日志不存原地址或秘密。有效期取所有输入最早失效时间。报价调用设超时、有限重试、配额及指标；跨会话缓存、CDN 与自动 Provider 切换属于后续优化。
6. 过期结果可明确标为浏览估算。税关、物流、FX 或权威规则缺失、超时、矛盾时，保留购物车并阻止受影响的正式结算。替代 Provider 必须已审核相同口径且仍有效。对显式免税／零税记录证据及原因。

| 金额所在位置 | 契约与验收 |
| --- | --- |
| 报价、快照及界面 | 币种＋指数＋整数最小单位；对外接口用整数字符串，呈现时格式化。Mock 覆盖 JPY 101、USD 1.01、KWD 1.001 等独立金样，费用合计与尾差可逐行核对。 |
| Vendure Order／Payment／Refund | 锁定 MoneyStrategy 与列范围。3.8.2 默认 precision=2；显式转换并反向校验整数与精确值，检查原生累计及数据库上界。M1 仅 USD 贯穿订单；三位币在原生链路证明无损之前限报价。 |
| Stripe Intent、capture 与 refund | 用同一币种适配器双向转换，依账户、支付方式、Stripe 特殊最小单位及限额验证。USD 1.01 对应 101；支付及退款共用规则，不允许截断、浮点或隐式换币。 |
| 回调、退款与结算对账 | 用原币核对授权、实扣、已退及可退金额；另存结算币、汇率和手续费。整数往返、边界、全退、分退累计及对账通过后才可逐币开放，见 AT-25 与 AT-26。 |

<a id="arch-08"></a>

## A-08｜税务、海关和费用来源

- **数据模型。** 复用 Product、ProductVariant 与 TaxCategory。用权限限制的自定义字段或版本化插件实体存 SKU/商品 HS Code（法域和版本）、原产国、申报名称、材料/用途等申报属性、申报价值及币种、估值方法和来源单据、商品及进口目的地限制。旧 SKU 缺资料标记待审，禁止编造或压低申报值。商品原产国独立于深圳发运地。 [Vendure 自定义字段](https://docs.vendure.io/current/framework/developer-guide/custom-fields)
- **分账。** 香港利得税进入企业财税；内地采购/出口相关税费记录成本或财务证据；目的地交易 VAT/GST/Sales Tax、进口关税、进口税及商业清关费单独分类。分别记录计算、登记、征收、实际缴纳和申报状态及责任方。DDP 通常由卖家负责进口清关及相关费用，DAP 通常由买家负责；合约、指定地点与法域资格须审核，不根据术语推定哪个公司可担任进口人。 [香港税务局利得税](https://www.ird.gov.hk/eng/tax/bus_pft.htm) · [ICC Incoterms 2020](https://academy.iccwbo.org/wp-content/uploads/2020/08/803E_Incoterms-2020-Wallchart-A4.pdf)
- **费项接口。** `TaxProvider` 负责目的地交易税，`LandedCostProvider` 负责进口税关与清关费。输入考虑实际地址、SKU/HS、原产、合规申报值、交易金额、运费、币种、条款及适用登记／免税依据。返回类型、税基和计算来源、金额、币种、收付主体、覆盖、有效期、版本及状态。状态区分已计算、有据零税、明确不适用、缺项和错误。
- **规范费项。** 用法域、征税事件、行／包裹、规范费用类型、适用税基和责任确定费用身份；对同一身份指定唯一来源和结账位置。比较原生税率、两个 Provider 及物流 DDP 组合。返回只含套餐且无法核对明细或明确覆盖时，隔离待审；单一合法来源须经过批准。税基冲突时先停用报价，不能把责任或金额不同当成两笔费用。依法同时存在的消费税和进口税分别保留。计算不替代税务登记、实际缴纳或申报。 [Vendure 税行扩展](https://docs.vendure.io/current/framework/reference/typescript-api/tax/tax-line-calculation-strategy)

### 候选与验证边界

候选均为 TBD-05 或 TBD-12。P2 用 Mock。P6 批准联调后按香港账户、深圳直发、商品及国家、出口合规、DDP/DAP、责任和账单可追溯性验证。留存文档及 API 版本、价格/配额、延迟、SLA、数据协议和退出方案。适配器只缓存、展示和持久化合同允许的数据；审计快照优先留本系统计算字段及获准的来源引用。无法依法保留必要金额及审计依据，或条款不允许展示所需报价时，相关服务或线路维持关闭。

| 候选 | 官方可查能力与待验证 |
| --- | --- |
| Stripe Tax | Tax API 支持交易税计算、记录及冲销。缺少相应活跃登记等情形可能返回零，须检查原因。进口关税及深圳直发适用性另核；Stripe 支付插件不自动启用税务适配。 [Tax API](https://docs.stripe.com/tax/standalone-tax-api) · [零税原因](https://docs.stripe.com/tax/zero-tax) · [地区覆盖](https://docs.stripe.com/tax/supported-countries) |
| Zonos Landed Cost／Inclusive Pricing | 有到岸成本查询和将费用纳入商品价的方案。核实费用分项、估算与保障范围、重叠及路线适用性。 [到岸费用](https://zonos.com/developer/types/LandedCost) · [Inclusive Pricing](https://zonos.com/docs/global-ecommerce/inclusive-pricing/calculated/manage-inclusive-pricing) |
| Easyship | 有运费及税／关税估算接口。核实实际线路、报价所含费用、有效期和责任。 [运费](https://developers.easyship.com/docs/how-to-get-shipping-rates) · [税与关税](https://developers.easyship.com/docs/how-to-calculate-taxes-and-duties) |
| Avalara | 有 AvaTax Cross-Border。接入产品、国家、主体、登记或申报服务及同类税重叠分别核实。 [Cross-Border API](https://developer.avalara.com/products/crossborder) |
| DHL Express | MyDHL API 官方资料记载 Landed Cost。验证账户权限、线路、费用和账单覆盖。实际端点、版本与产品以获批账户为准。正式方案须确认是否允许留存、缓存及对外展示报价资料。 [MyDHL API 能力和条款](https://developer.dhl.com/api-reference/mydhl-api-dhl-express?lang=ja&language_content_entity=en) |
| 深圳物流商 | 云途、递四方 4PX、燕文、顺丰国际、菜鸟国际的公开线路、跟踪或开放资料用于初筛。香港签约、深圳集货与一件代发、报关、实时运费/税关分项、DDP 及逆向仍逐条验证。 [云途](https://www.yunexpress.com/our-solutions/b2c-dedicated-line) · [4PX](https://open.eu.4px.com/apiInfo/api) · [燕文](https://opendocs.yw56.com.cn/webfile/6993833835662151680/) · [顺丰国际](https://openapi-portal.sf.global/document?firstMenu=GUIDE&secondMenu=164) · [菜鸟](https://www.cainiao.com/en/) |

<a id="arch-09"></a>

## A-09｜跨境物流报价、履约和逆向处理

| 模块 | 实现边界 |
| --- | --- |
| 来源与包装 | Vendure StockLocation 及变体库存为内部可售和分配依据。插件关联深圳供应商、集货/仓点及地址、包裹重量、尺寸和限制。多库显式扩展 StockLocationStrategy 并实测；默认策略主要使用默认位置。禁止在多个来源重复计库存。 |
| `ShippingProvider` | 用实际地址、来源、SKU 数量、实重与尺寸/计费重、币种和 DDP/DAP 报适用路线、运费分项、ETA、时效和责任。复用 ShippingEligibilityChecker 与 ShippingCalculator，读取共享报价上下文，避免每种配送方式重复向外请求。 |
| `FulfillmentProvider` | 复用 Fulfillment、FulfillmentHandler 与原生状态。支持第三方集货和一件代发，P2 虚拟下单和运单。保存包裹与行、实际承运商、路线、外部单号、出口和进口责任主体、约定地点、费用与凭证引用。发运成功与真实费用到达可异步。 |
| 跟踪及逆向 | 验证 Webhook／轮询来源并去重，映射途中、清关待补件／异常、送达、拒收、退回及退货；乱序不得回退正常状态。保留原状态码。逆向关联原运单、订单行数量和回库判定。退款、物流退回、库存及成本独立记录。 |

作业幂等键按供应商账号、包裹和动作版本。发运结果未知先查单，不盲重试；已交运取消需人工或经服务商补偿。买家仅看到自己的预计及实际节点。保护地址、账号、清关证据及后台成本。 [库存策略](https://docs.vendure.io/current/framework/core-concepts/stock-control) · [配送计算](https://docs.vendure.io/current/framework/core-concepts/shipping) · [履约扩展](https://docs.vendure.io/current/framework/core-concepts/fulfillment)

<a id="arch-03"></a>

## A-03｜Stripe Sandbox 和订单一致性

**2026-12-02 支付与退款选型。** 在 Vendure 3.8.2、stripe-node 23.2.0 上实际运行了社区插件 2.0.0 的发布代码。插件可以手工扣款、通过 SDK 验签、在成功通知重投时补记一次结算，也能提交两笔独立的同额退款。其默认创建键在同额换址后复用；原生后台通过该插件执行扣款时，处理中也可返回成功。授权过期后商家仍要关闭订单来释放库存；同一退款申请在应用重启后重新提交会使用新的请求键，handler 返回原付款编号。漏通知时的主动查询由项目承担。[组件验证与复跑](docs/evidence/payment-architecture.md) · [插件文档](https://docs.vendure.io/current/community-plugins/stripe-plugin#manual-capture-authorize-then-capture) · [发布版入口](https://github.com/vendurehq/community-plugins/blob/470283aaa70f3ec038ef6fc7f3cf0dbf214575f0/packages/stripe-plugin/src/index.ts)

| M1 职责 | 采用方案 |
| --- | --- |
| 订单、库存分配、付款和退款记录 | 使用 Vendure 的 OrderService、StockMovementService、Payment、Refund 和 Dashboard。退款沿用原生渠道、订单状态及可退额检查；将已创建的 Pending Refund 计入占额一次。 |
| 卡片录入、额外认证、签名和外部资金对象 | 使用 Stripe.js 与 stripe-node 的公开接口。当前本地使用真实 SDK 验签及模拟支付提供方。沙盒连接在 M1-14A 接入。 |
| 项目需要补充的行为 | 保存已确认报价及其付款尝试、单次操作键和退款申请号，收件箱去重、主动补查未知结果。仅在金额和库存都核实后结算；仅在明确未扣款时释库。 |
| 社区插件 | 2.0.0 的公共入口将付款处理器、Shop 创建入口和回调一起注册。当前采用上面两项成熟组件并保留一个执行者。插件发布支持独立使用的公开扩展点，或相关行为有变时，先复跑同组用例，再决定替换范围。 |

**唯一支付入口（M1）。** 下文 PI 指 Stripe PaymentIntent，一次付款尝试对应一个 PI。 英语店面使用 Stripe Payment Element、USD 沙盒卡及 PaymentIntents；本期不注册 Checkout Sessions。项目在 VendurePlugin 内使用公开 PaymentMethodHandler、OrderProcess、OrderService 及 stripe-node，把支付、取消及退款投影到 Vendure 原生 Order、Payment、Refund。只注册一个受控 Shop 付款入口和一个项目 Webhook。社区插件 2.0.0 的公开创建入口返回 client secret，默认创建键使用订单码与金额；退款创建与返回标识也未完整表达本项目的退款申请。M1 不同时加载该插件的 resolver、handler 或回调，与 SDK、API、Webhook 版本一起锁定审阅来源。 [创建与幂等源码](https://github.com/vendurehq/community-plugins/blob/470283aaa70f3ec038ef6fc7f3cf0dbf214575f0/packages/stripe-plugin/src/stripe.service.ts#L111-L141) · [原退款请求](https://github.com/vendurehq/community-plugins/blob/470283aaa70f3ec038ef6fc7f3cf0dbf214575f0/packages/stripe-plugin/src/stripe.service.ts#L281-L299) · [原退款映射](https://github.com/vendurehq/community-plugins/blob/470283aaa70f3ec038ef6fc7f3cf0dbf214575f0/packages/stripe-plugin/src/stripe.handler.ts#L152-L172) · [Vendure 支付扩展](https://docs.vendure.io/current/framework/reference/typescript-api/payment/payment-method-handler)

**创建、确认和库存。**

1. 浏览器提交所选行与数量、地址、路线、已确认 quoteId／版本及 Stripe.js 创建的短期 ConfirmationToken。服务端从会话取出本人的活跃订单，以 A-07 重算；客户端的价格、币种、付款状态与订单归属声明均不能作为依据。冻结结账时，一次短事务核对订单修订、快照和库存，创建唯一活动 PaymentAttempt 及到期时间；同单同次重试返回同一尝试。唯一键至少区分环境、账号、订单与尝试号，并把 quote 版本、币种和金额作为不可变关联。原生支付方式资格、状态转换和 handler 也检查后端内部授权，禁止从原生 addPaymentToOrder、直接状态转换、其他支付方式或 Admin 替代入口跳过守卫。不得把可由买家提交的 metadata 当内部授权。
2. M1 单库位使用定制 StockAllocationStrategy，在**首次进入 ArrangingPayment 的同一原生事务**内校验并分配；3.8.2 此时支持锁 StockLevel 并重新查可售量。其后进入 PaymentAuthorized／PaymentSettled 不再分配。并发测试须使用真实 PostgreSQL 事务。原生流程在进入 ArrangingPayment 时还会重新应用行价、促销、税和运费。该事务提交前以原生重算后的行、费项、责任、币种和总额逐项对比已确认报价；不一致则回滚占用／操作记录，返回新报价请买家确认。后台仅对已经提交的有效占用发起支付；有未决尝试的订单禁止改行、来回切换状态或重复占用。固定短期占用、每会话限额、超时恢复任务，截止时间早于可用授权期限。实际支付前要用获准 Sandbox 卡验证额外认证后重确认、手工扣款、收件箱回补和全/分退；不能证明这些路径时保留失败证据，关闭该组合。活动购物车按行取消会被拒绝；整单按 ID 取消则可进入 Cancelled，该路径不会替活动车释放先前分配的库存。M1-06 在原占用已释放且无付款时，用整单取消归档保留流水的旧车，并将剩余商品转入新车。确认无资金风险后，在同一事务锁定占用、用 StockMovementService.createReleasesForOrderLines 释放实际未释放数量、经订单流程回到 AddingItems 并关闭旧尝试，允许下一次有效占用。已下单的取消走 OrderService.cancelOrder，不能再手工释放同一批库存。分配／释放的唯一关联需区分多次结账轮次。关闭浏览器不会直接释放可能已经扣款的库存。 [锁定版默认订单流程](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/config/order/default-order-process.ts#L355-L389) · [取消规则](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/service/helpers/order-modifier/order-modifier.ts#L265-L353) · [库存释放服务](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/service/services/stock-movement.service.ts#L434)
3. 服务端用快照的金额、卡种和币种创建 PI，设 confirmation_method=manual（服务端确认）与 capture_method=manual（先授权再扣款）。Payment Element 配置与 Intent 一致；浏览器只负责卡信息和必要的 next_action。需要额外认证时由 Stripe.js 处理，回到 requires_confirmation 后服务端再次核查快照有效性、市场、币种、占用及授权，再执行新一轮确认。每一轮 confirm 有独立序号，同轮重试共用原操作键。前端、跳转成功页及客户端 secret 均无权宣布收款。 [服务端收款](https://docs.stripe.com/payments/finalize-payments-on-the-server) · [确认语义](https://docs.stripe.com/api/payment_intents/confirm) · [授权与扣款](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method)
4. 将 create、confirm、capture、cancel、refund 分别登记为持久操作，保存业务键、参数摘要、目标对象和处理状态。本地锁定尝试并提交操作记录后才调用 Stripe，避免在网络等待时持有库存／订单锁。首次确认须在短期凭据有效且在内存可用时执行；进程中断后先查 PI，若确认从未提交且需新凭据，让买家重新确认。超时或进程退出时先查官方对象／原请求，再按相同键与相同参数恢复。只能由当前有效尝试取得扣款许可。向 Stripe 发 capture 前复查市场、有效快照、已授权金额、未过期且足额的库存占用；失效或不允许则撤销未扣授权，待实际状态确认后释放。撤销与扣款竞态进入核对，任何第二次收款尝试须等待前次结果明确。超过提供商幂等保留期且无法证明结果时挂起人工核查。 [Stripe 请求幂等](https://docs.stripe.com/api/idempotent_requests)

| Stripe 权威状态／证据 | Vendure 侧动作与用户体验 |
| --- | --- |
| requires_action、requires_confirmation、processing | 标示需认证或处理中；只读恢复查询，不发货。认证完成与服务端复查通过才能继续确认。 |
| requires_capture（含 amount_capturable_updated 通知） | 核对 PI、快照与可扣金额后，原生 Payment 记 Authorized。已分配库存且所有条件合格，才按同一操作键发起一次全额 capture。 |
| succeeded | 从 Stripe 验证实收 amount_received、币种、账号和 PI 关联与快照一致后，经原生服务使 Payment Settled、订单 PaymentSettled，才允许履约。重复通知返回已有结果。 |
| payment_failed／requires_payment_method、canceled、授权过期 | 支付被拒记录当次失败原因。核实未扣款、撤销仍可用的旧 PI 后才释放或允许新尝试。不能用迟到失败覆盖已扣款。结果未知保留复查任务。 |
| 本地写入失败、金额／币种不符、无可履约订单却查得已收款 | 隔离，禁止自动发货或再次收款，后台显示差异；用原 PI 回补状态或由获准人员发起可追踪退款。已发生的资金变动只能以新事实补偿。 |

原生 handler 只读取服务器已核实且绑定本尝试的外部事实。Worker 在确认授权后经 OrderService.addPaymentToOrder 记录 Authorized，在核实实扣后经原生结算服务推进 Settled；创建/结算 handler 均不得对同一事实再调用一次 Stripe。Worker 缺少授权事件但先观察到 succeeded 时，按有效快照和实际 PI 补齐允许的原生顺序；找不到有效占用或金额不符则隔离。为 (环境, 账号, PI) 绑定唯一原生 Payment，库存分配、通知发送与支付服务分别按自己的业务键防重。

**本地提供方与真实查询。** M1-10 Worker 先在订单事务外读取提供方结果，随后锁单并核对尝试、快照、占用和已完成的操作。模拟器可以用自己的事务锁及到期时间证明一次创建从未被接受；这个证明只对合成提供方成立。真实请求超时、暂时查无结果或拿不到对象编号时，保留操作和库存，使用原操作键及权威对象核对；无法确定的转人工。禁止以线上调用占住本地订单锁。已知授权对象缺失且已过期时保留库存供核查。

**Webhook 和恢复。** 本地获准后用 Stripe CLI 转发至 /payments/stripe。用未经解析或重编码的原始字节、Stripe-Signature、对应端点的签名密钥和 SDK 时间容差验签。验签失败返回 400。签名有效后持久收件箱以环境、期望账户上下文及 event.id 建唯一约束，核对 livemode、付款／退款对象与已绑定账号（单账户端点按专用凭据绑定；可在该账号取回对象）。提交成功才回 2xx；暂时不能持久化回 5xx。已持久的重复事件回 2xx。签名正确但不匹配的事件隔离留证，不推进行为。Worker 独立处理并记录终态；重投、乱序或异名事件均用 PI／退款 ID、允许的状态迁移及唯一业务键校验。定时按过期未完成记录查询 Stripe，补齐漏通知，人工可重放同一工作项。只保留所需字段和脱敏关联 ID；签名密钥、client secret、token、卡数据不入库或日志。 [Webhook 投递、验签与顺序](https://docs.stripe.com/webhooks)

**数据约束。** PaymentAttempt 存快照引用、订单/渠道、环境/账号、金额/币种、尝试轮次和状态；每个订单最多一个活动尝试，每个 (环境, 账号, PI) 唯一。操作表保存 (attempt 或 refundRequest, 动作, 轮次) 唯一键及状态，收件箱另以 (环境, 账号, event.id) 去重。退款申请关联原生 Payment/Refund、服务端操作号、独立的 Stripe 退款对象及处理结果；各表状态迁移需预期版本或行锁。订单与付款事实归 Vendure，外部操作表只负责交付、恢复及审计。

**退款。** 授权人员在 Admin 选择原已扣 Payment、理由、行／运费与金额。事务中锁原付款，以“实扣 − 已成功退款 − 处理中已占金额”核对可退额，生成唯一 RefundRequest 和外部操作键；用户重复提交同一申请复用键。两次合法的同额分退使用不同申请号。原生 Refund 一旦以 Pending 建成，申请和该记录共用一份占额；同一付款行锁覆盖并发的额度判断与落库。由受控 Admin 操作调用 OrderService.refundOrder；handler 校验受信申请并返回 Pending，保存 Vendure Refund 与申请关联后才允许队列执行。禁止用原生手工退款、标记已结算或替代调整绕过。Worker 向 Stripe 发送原 PI、原币种对应的整数金额及同一幂等键。落库独立的 re_… 和原 pi_… 关联；外部已创建而本地中断时，先按原键／关联查证恢复。关联支付和退款申请的不可猜测业务 ID 可写入 Stripe 对象 metadata 便于回补，不含地址或个人资料；金额、归属和账号仍要独立核对。以退款事件或主动查询核对状态：pending／requires_action 占额度并待查，succeeded 确认已退，failed／canceled 核实后释放占额、记录原因及异常；已入账后的冲正写补偿记录。用 OrderService.transitionRefundToState 推进允许的原生转换，把提供商状态及 re_… 写入受限映射；原生终态后的冲正走关联纠正流程。任何原生状态不支持的外部状态保留映射及审计，禁止直接改核心表。退款不自动等于退货、回库或撤销整单。M1 限经授权的 Sandbox 用例，覆盖独立全退、两次同额部分退、余款退及中断恢复。 [Stripe 退款](https://docs.stripe.com/refunds) · [Vendure 原生退款流程](https://github.com/vendurehq/vendure/blob/v3.8.2/packages/core/src/config/refund/default-refund-process.ts)

**证据。** AT-05 验证正常与失败付款及认证恢复，AT-26 验证逐币种准入，AT-27 验退款一致性，AT-28 验订单所有权，AT-29 验最后一件。Sandbox 与本地合成故障应分别标记。

<a id="arch-10"></a>

## A-10｜预计利润、实际成本与财务对账

- **事实来源。** Vendure 持有 Order、OrderLine、Payment、Refund、Fulfillment。插件以订单、行或包裹引用保存 `OrderEconomicsSnapshot`、`CostEntry` 和 `ReconciliationMatch`。记录基础售价、实际售价及折扣、采购、包装和第三方集货／仓储、国际运费、进口税关/清关、卖家承担税费、Stripe 手续费、汇率及换汇成本、广告营销、退款/拒收/退货损失及其他订单成本。记录原币及报告币、FX 来源与时间、估算或实际、正负方向、归属、分摊、版本、证据及去重键。用追加或冲正反映实际及修订，保留原预计。
- **`OrderEconomicsService`。** 最终报价阶段计算预计并留风险结果。发货后追加实际履约和其他账单，比较预算与实际，按 SKU（含共同费用分摊）和目的国汇总。在同一报告币下计算：
  - 净销售收入 = 买家已付 − 已退买家金额 − 净代收税费。净代收税费 = 原代收金额 − 已冲减的代收部分。内含优惠在成交价中体现，另记录展示用优惠。商家承担的税关等作为成本，代收代付税费根据已审核的责任归属从收入扣除。
  - 贡献利润 = 净销售收入 − 商家净归属成本。已扣收入的退款/折扣及代收税、已反映在 FX 折算的费用均不重复扣。增量退回、拒收与不可收回成本作为成本，以已确认的回收或冲销抵扣。利润率 = 贡献利润 / 正净销售收入，分母非正显示不可用。企业利得税在企业报表单独处理。
  - 在下单前按照相同口径使用预计应收、应代收与预计成本。缺少关键预计成本标为不可判定，正式预测不能用零跳过条件。亏损或低于批准阈值告警、阻止或送人工，策略与分摊见 TBD-13。实际不齐显示待对账，禁止以预计覆盖实际。
- **`FinancialReconciliationService`。** 对比订单及报价快照、Stripe 付款/退款和余额交易、结算批次、物流与税关单据。按环境、来源账号、记录及订单/包裹键去重。允许一对多与多对一匹配，按交易币、结算币、手续费、税、FX 与净额核对差异，未匹配、重复、跨账期或异常差额进待处理队列。调整保留原记录、审批和原因。M1 先逐笔核对 USD 沙盒支付及退款，保留订单/PI/退款 ID 与未决项。P3 用确定性引用和合成账单演练逐笔匹配、批次汇总、差异与受限导出；多对多可保存人工核实的关联，自动匹配引擎与分析看板延后。P6 以获批实际数据验收。导出订单、退款、税费、支付、差异及证据 ID、报告币、口径版本和缺口，按权限脱敏。为会计、税务及 OPC 分析提供可信来源，正式总账及法定报表另行处理。 [Stripe 余额交易字段](https://docs.stripe.com/api/balance_transactions/object) · [Stripe 结算对账](https://docs.stripe.com/reports/payout-reconciliation)

<a id="arch-04"></a>

## A-04｜多渠道适配边界

P3 定义版本化契约、唯一键和本地模拟。P5 按明确业务需求和权限逐平台实现。外部平台账号可映射到指定运营 Channel。第三方字段和状态保留在映射层。Vendure 持有内部目录、交易和库存业务记录，外部平台持有其对消费者的刊登、订单和履约状态。

| 边界 | 拟记录或处理 |
| --- | --- |
| 渠道账号 | `platform + account + marketplace`，关联 Vendure Channel、库存池和授权范围，密钥只存引用。 |
| 商品和库位映射 | 核心 variant ID、内部 SKU、外部 SKU／listing ID、库位及版本。停售、冲突和人工修正可追踪。 |
| 库存投影 | 从 Vendure 可售量生成带版本的渠道配额。防止把自履约和平台仓库存重复计入。权威及分配受 TBD-06 约束。未映射项等待处理。 |
| 外部订单 | 以 `platform + account + marketplace + externalOrderId` 唯一，记录状态、币种、金额与履约归属。经实测支持后，由适配器调用 Vendure 公开服务写入，能力无法满足时暂停导入。 |
| 同步可靠性 | 插件负责映射表和收件箱。重放不重复扣库存或建单。拟采用事务性 outbox 或等价可恢复机制。按账号限流、有限退避、失败隔离，按时间窗或游标回补与对账。 |

Ozon Seller API 与 Amazon SP-API 分别核对商品刊登、库存、订单、履约和授权，并维护接口版本及退役时点。平台认证和能力由获准环境验证。 [Ozon Seller API](https://docs.ozon.ru/api/seller/en/) · [Ozon 方法退役公告示例](https://dev.ozon.ru/news/734-Otkliuchenie-starykh-metodov-Seller-API-dlia-raboty-s-postingami/) · [Amazon SP-API 入门](https://developer-docs.amazon/sp-api/docs/onboarding-overview)

<a id="arch-05"></a>

## A-05｜原生 MCP、审批与外部协议

- **Vendure 原生能力**。3.8 起，`@vendure/mcp-plugin` 提供 Streamable HTTP 的 `/mcp/admin` 与 `/mcp/shop`，`@vendure/mcp-sdk` 支持自定义工具。Admin 需管理员 OAuth。Shop 默认可匿名，认证模式需顾客 OAuth 及项目的店面同意界面。内置工具具备权限与开关，管理员 grant 可绑定渠道，并提供撤销和调用日志。开发查资料使用的 Vendure 文档 MCP 与店铺运行时是独立服务。 [快速入门](https://docs.vendure.io/current/framework/mcp-server/quick-start) · [内置工具](https://docs.vendure.io/current/framework/mcp-server/built-in-tools) · [管理](https://docs.vendure.io/current/framework/mcp-server/administration)
- **启用顺序**。P1–P3 不加载商店 MCP 插件。P4 在获准的非生产环境完成迁移，先以受限角色验证 Admin 只读，再按白名单验证 Shop 公共目录。匿名端仅允许最少目录字段。关闭未列入白名单的工具，并验证直接调用同样失败。客户身份、购物车和订单工具需要分别批准、验证授权边界及撤销。分别验证 Shop 下单与 Stripe 结算。买家通过受控入口确认付款。原生写工具如无法贯穿 A-07 报价和市场核验则关闭，获准能力改走共享服务。OPC 可按权限读利润、物流异常、财务和定价预演，写入需审批。外部工具只返回同等报价及买家自己的交易信息，不返回内部成本或利润。 [配置](https://docs.vendure.io/current/framework/reference/core-plugins/mcp-plugin/mcp-plugin-options) · [上线加固](https://docs.vendure.io/current/framework/mcp-server/production)
- **消费者委托。** 外部购物 Agent 以自己的客户端身份在买家同意页取得用途明确的授权；通过 OAuth 授权码与 PKCE 或经审定的等效协议，由消费者在受信店面完成认证。grant 绑定消费者、client_id、品牌/Channel、受众、作用域、有效期，按需限定购物车或订单；每次调用检查当前主体、对象所有权、scope 及撤销状态。公共目录可匿名；读订单、改车各自授权。付款交接由消费者确认，导出隐私、删号、退款执行及其他 Admin 权限不授予购物 Agent。消费者可查看、撤销授权；撤销后缓存与续期同步失效。Agent 不接触消费者密码、邮箱验证码、查单链接或消费者会话 Cookie。P3 合成契约，P4 非生产逐项验证，原生工具不能实施这些限制时保持关闭。 [OAuth 安全实践](https://www.rfc-editor.org/rfc/rfc9700)
- **应用审批系统**。OAuth 同意、工具注解和 Agent 文本均不授予单次业务审批。Agent 的高风险工具及替代原生写入默认关闭。获准扩展动作走服务端执行器，绑定申请者、审批者、环境、Channel、动作、对象、规范化参数摘要、预期版本和有效期。在执行前再次校验授权、撤销与前置条件，原子消费一次性审批并去重。按稳定键记录结果，重试前核对副作用。Dashboard、Admin API、内部执行器和 MCP 都受权限及隔离控制。Agent 持有的凭据无法直达替代写入路径。见 [授权规则](AGENTS.md#authorization)。
- **外部协议**。ACP（Agentic Commerce Protocol）与 UCP（Universal Commerce Protocol）有各自规范、能力标识、版本及参加条件。P5 固定拟支持规范版本，验证目录、报价、购物车、结算交接和订单查询映射，支持能力发现和安全拒绝未知能力。可以交接到受控店面，由买家确认商品、配送、税费、金额及支付授权。密钥、支付凭据及完整顾客数据禁止进入模型上下文。平台接纳、协议版本、令牌支付与生产依赖 TBD-11。官方规范仓库声明 Apache-2.0，服务条款及准入分别核查。 [ACP 官方规范](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol) · [UCP 规范](https://ucp.dev/specification/overview/) · [UCP 官方仓库](https://github.com/Universal-Commerce-Protocol/ucp)

<a id="arch-06"></a>

## A-06｜本地运行、质量和未来部署

**本地。** Compose 服务拟为 `db`、`migrate`、`commerce`、`worker`、`storefront`，邮件预览可内置。PostgreSQL 与素材落持久卷。DB 健康后运行单次迁移，API／Worker 在迁移成功后启动，失败时停止启动流程。使用 Vendure 的持久 SQL 队列。仅绑定回环地址，数据库保持在内部网络。用版本化迁移、幂等合成数据、健康检查和关联 ID 验证重启及恢复。 [迁移](https://docs.vendure.io/current/framework/developer-guide/migrations) · [Worker 队列](https://docs.vendure.io/current/framework/developer-guide/worker-job-queue)

**迁移契约。** 本地、CI、沙盒及生产的持久库均显式设 dbConnectionOptions.synchronize: false。每次实体、字段、索引及唯一键变更随版本交付审阅过的迁移。单一迁移执行者加互斥锁，成功退出才启动 API 和 Worker。测试空库初始化、上一已支持结构及既有订单/金额升级、重复执行无副作用、迁移失败时应用与 Worker 均不启动。首次无历史版本可用版本化旧结构及合成行作夹具。生产采用先扩列／回填／验证、切换读写、再另批收缩；失败恢复依赖已演练的备份或向前修复，涉及数据损失需人工批准。

**未来云候选。** Next.js 和 Vendure API 运行在 Google Cloud Run 服务，Worker Pool 按持续队列消费与所选区域能力验证。Cloud Run Job 单任务迁移，由唯一流水线串行触发。Cloud SQL PostgreSQL 使用私有网络及专用服务身份，密钥用 Secret Manager。Cloud Storage 通过经验证的 Vendure Asset Storage Strategy 接入。Artifact Registry 保存版本镜像，Cloud Logging／Monitoring 收集结构化日志、指标和告警。区域、预算、配额与规模 TBD-08。 [Cloud Run 资源模式](https://docs.cloud.google.com/run/docs/resource-model) · [Cloud Run 访问 Cloud SQL](https://docs.cloud.google.com/sql/docs/postgres/connect-run) · [素材存储策略](https://docs.vendure.io/current/framework/reference/typescript-api/assets/asset-storage-strategy)

**网络和发布。** Cloudflare 用于未来公开店面，启用 Full (strict) 和有效回源证书，结合受限 GCP 入口和源站访问策略阻止绕过。公网只暴露获批店面、公共素材和需验签的支付回调等路径。Webhook 不受改变请求或要求交互验证的规则影响。管理端及 Admin MCP 经独立受控入口与强身份认证，Shop MCP 出口单独评估。测试与生产使用独立项目、账号、数据库、服务身份、密钥和日志。演示站启用访问控制、测试标识及禁索引。 [Cloudflare 严格回源](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/) · [缓存绕过](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)

**生产门禁。** 采用向前兼容的迁移、已验证的旧代码与新 schema 兼容窗口、版本固定和操作前快照。发布前演练隔离恢复，验证数据及队列完整性并记录实测 RPO/RTO。破坏性迁移需独立审批及恢复路径。为错误率、报价或税关异常、调用预算、对账差额、异常支付、回调堆积、队列滞留及异常访问设置告警并指定值班人。每次发布记录审计、凭据轮换、依赖检查、回滚触发条件和责任人。按 [P6 门禁](ROADMAP.md#production-gates) 收证，云沙盒、生产设施、服务联调及逐市场真实销售分别验收和审批。

## 技术设计追溯

| 架构 | 需求 |
| --- | --- |
| [A-01](#arch-01) | R-01、R-02、R-07、R-18、R-19、R-20 |
| [A-02](#arch-02) | R-01、R-02、R-03、R-04、R-06、R-07、R-19、R-20 |
| [A-07](#arch-07) | R-02、R-04、R-05、R-14、R-15、R-16、R-18 |
| [A-08](#arch-08) | R-03、R-14、R-15、R-16、R-18 |
| [A-09](#arch-09) | R-04、R-06、R-14、R-16、R-17、R-18、R-20 |
| [A-03](#arch-03) | R-02、R-04、R-05、R-06、R-13、R-14、R-17、R-18 |
| [A-10](#arch-10) | R-05、R-06、R-14、R-15、R-16、R-17 |
| [A-04](#arch-04) | R-08 |
| [A-05](#arch-05) | R-09、R-10、R-11、R-14、R-17、R-18、R-20 |
| [A-06](#arch-06) | R-12、R-13、R-18 |

首版保持原版 Vendure 与模块化单体，用 Mock FX、税关、承运和成本及 Stripe Sandbox 验证本地交易闭环。真实接入分阶段推进。微服务、跨地域多活、全球法规库、专用搜索集群、自建支付账本及正式总账延后。
