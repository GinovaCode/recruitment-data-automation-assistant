# 招聘数据自动化助手

把招聘过程中的非结构化信息（企业微信群聊、腾讯文档、PDF 简历）转成结构化招聘数据，并提供招聘看板。

面向真实使用场景，而不是演示：多租户隔离、登录鉴权、落库配额、幂等写入、操作留痕、结构化日志。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [功能](#功能)
- [快速开始](#快速开始)
- [数据存在哪里](#数据存在哪里)
- [环境变量](#环境变量)
- [架构](#架构)
- [接口](#接口)
- [数据模型](#数据模型)
- [安全设计](#安全设计)
- [测试](#测试)
- [常见故障](#常见故障)
- [部署](#部署)
- [从 v1 演示版到 v2 的改动](#从-v1-演示版到-v2-的改动)

---

## 它解决什么问题

招聘进展散落在群聊、文档和简历里，靠人力整理有三类损耗：

- 同一条进展在群里被复述多次，手工汇总容易漏、容易重
- 简历里的关键信息（学历、技能、经历）要人眼逐份抄进表格
- 招到哪一步、哪个岗位积压，没人能随时答得上来

这个系统把这些输入直接转成结构化记录：候选人、岗位、阶段、负责人、下一步，并自动汇总成漏斗和分布图。

---

## 功能

### 文本抽取

粘贴群聊记录或文档内容，AI 输出结构化招聘记录。针对真实群聊做了专门处理：

- 一句话被拆成多条短消息时，结合上下文合并理解
- 用「他 / 那边 / 这个人」指代时，回溯上文推断具体候选人
- 寒暄、表情、「收到」这类无信息内容直接忽略
- 同一件事被多人重复提到时只保留一条

抽取结果在界面上可逐字段修改，确认后才入库。

### 简历解析

上传带文字层的 PDF 简历，抽取姓名、性别、年龄、联系方式、学历、院校、专业、投递岗位、工作/实习/项目/校园经历、技能、亮点摘要。

- 原文一并入库，方便复核抽取是否准确
- 按「姓名 + 手机号 + 邮箱 + 院校」自动去重，同一份简历不会重复入库
- 扫描件会明确提示需要 OCR，而不是只报一句解析失败

### 招聘记录库

分页、关键词搜索、按阶段筛选、按多种字段排序、单条与批量删除（软删除，可追溯）。

### 招聘看板

服务端聚合，带时间窗口（7 / 30 / 90 天）：漏斗、岗位分布、来源分布、学历分布、意向岗位分布、AI 调用量与失败次数。

### 操作留痕

导入、删除、改密、加人都会写审计日志，谁在什么时候做了什么可查。

---

## 快速开始

要求 Node.js 18 以上。

```bash
npm install
cp env.example .env      # 按需填写，见下方「环境变量」
npm start
```

首次启动会自动建库并创建初始管理员（仅当用户表为空时）。开发环境若未设置 `BOOTSTRAP_ADMIN_PASSWORD`，会跳过创建并打印警告。

打开 http://localhost:3000 ，用初始管理员账号登录。

开发用最小配置：

```bash
SESSION_SECRET=$(node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))")
BOOTSTRAP_ADMIN_EMAIL=admin@example.com
BOOTSTRAP_ADMIN_PASSWORD=AdminPass123!
DEEPSEEK_API_KEY=sk-xxxx
```

Windows PowerShell：

```powershell
$env:SESSION_SECRET = node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
$env:BOOTSTRAP_ADMIN_EMAIL = "admin@example.com"
$env:BOOTSTRAP_ADMIN_PASSWORD = "AdminPass123!"
$env:DEEPSEEK_API_KEY = "sk-xxxx"
npm start
```

---

## 数据存在哪里

这是被问得最多的问题，先说清楚。

**数据不在访客自己电脑上。** 浏览器只是界面，所有内容都发到运行这个 Node 服务的服务器上，写进服务器的一个 SQLite 数据库文件。

默认位置是项目根目录下的 `data/app.db`。同目录还会有 `app.db-wal` 和 `app.db-shm` 两个伴生文件，SQLite 开了 WAL 模式，备份时必须三个一起拷，只拷主库会丢掉最近未落盘的事务。

路径由 `DB_FILE` 决定。相对路径按项目根目录解析，不受启动目录影响，所以用 systemd、pm2、计划任务从别处启动都不会跑偏。

**多人共用一个库，但互相看不见。** 所有登录用户的数据都存在同一个库里，每条业务记录带 `workspace_id`。查询条件在数据访问层强制拼接租户，跨工作区读取在 SQL 层面就不成立。所以别人用的时候，他的数据和你的一样，都在这台服务器的 `app.db` 里，只是被 `workspace_id` 隔开。

**部署形态决定数据能不能留住。** 三种常见情况：

在你自己电脑上跑，只有你能访问，数据就在那个 `data` 文件夹里，关机不会丢，删文件夹才丢。

给同事用，程序跑在一台服务器（或一台常开的机器）上，所有人填这台机器的地址访问，数据也都在这一台机器的 `app.db` 里。

部署到云平台要特别注意：很多平台每次重新部署都会重建容器，本地磁盘随之清空。必须把 `DB_FILE` 指到平台提供的持久化卷，否则一上线数据全没。这是这类服务最常见的翻车点。

**什么时候需要换数据库。** 当前是单实例 SQLite 设计，适合单台服务器、并发不高、数据量在十万条以内的场景，优点是不用额外装数据库、部署零依赖。要同时跑多个实例做负载均衡，就必须换成 Postgres 或 MySQL，会话挪到 Redis。表结构和路由层不用大改，替换 `db.js` 的数据访问实现即可。

---

## 环境变量

完整清单见 `env.example`，下面是有实际影响的部分。

| 变量 | 说明 |
| --- | --- |
| `NODE_ENV` | `production` 时启用 Secure Cookie、关闭调试日志，并要求显式配置密钥 |
| `SESSION_SECRET` | 生产环境必须设置，否则拒绝启动 |
| `TRUST_PROXY` | 部署在 Nginx / Render 等反代后设为 `true`，否则限流会把所有访客算作同一个 IP |
| `DB_FILE` | SQLite 文件路径，相对路径按项目根目录解析；生产环境必须指向持久化卷 |
| `DEEPSEEK_API_KEY` | 平台级密钥；未配置时抽取接口返回 503，界面顶部提示，其余功能不受影响 |
| `QUOTA_DAILY_PER_USER` | 单个用户每日 AI 调用上限 |
| `QUOTA_DAILY_PER_WORKSPACE` | 单个工作区每日 AI 调用上限 |
| `QUOTA_WINDOW_MAX` / `QUOTA_WINDOW_MINUTES` | 短窗口限速，防连点 |
| `BOOTSTRAP_ADMIN_*` | 首次启动创建管理员，仅在用户表为空时生效 |

---

## 架构

```
server/
├── server.js            进程入口：启动校验 → 数据库 → 引导管理员 → 监听
├── app.js               应用装配：中间件顺序、路由挂载、错误收敛、优雅退出
├── config.js            配置集中读取与校验，缺关键项直接拒绝启动
├── bootstrap.js         首次部署引导（工作区 + 管理员）
├── db.js                SQLite 数据访问层，含迁移
├── schemas.js           所有写接口的入参校验
├── lib/
│   ├── errors.js        结构化错误（状态码 + 错误码 + 是否可外露）
│   ├── logger.js        结构化日志，自动脱敏
│   ├── password.js      scrypt 口令哈希、会话令牌生成
│   └── auth.js          会话认证与角色校验
├── middleware/
│   └── index.js         请求上下文、校验、限流、错误处理、审计
├── routes/              auth / records / resumes / extract / dashboard
└── services/
    ├── ai.js            AI 调用、JSON 收敛、字段归一化
    ├── quota.js         配额计量与幂等/去重键
    └── pdf.js           PDF 文本提取

public/                  前端（无构建步骤，原生 JS）
test/api.test.js         接口级测试
```

设计取舍：

- **不上 ORM。** 表结构简单，`better-sqlite3` 的同步 API 让事务和唯一约束用起来最直接，也避免了迁移工具链。
- **不上 TypeScript。** 项目规模不足以摊平构建成本；用 zod 把边界校验做在运行时，收益更直接。
- **SQLite 而非 Postgres。** 单实例、读多写少、数据量在十万条以内时，SQLite 配合 WAL 完全够用，且部署零依赖。真要多实例横向扩展，把 `db.js` 换成 Postgres 实现即可，上层路由不用动。

---

## 接口

所有业务接口都要求会话；未登录返回 401。错误统一为：

```json
{ "error": { "code": "BAD_REQUEST", "message": "...", "details": [], "requestId": "..." } }
```

### 认证 `/api/auth`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/login` | 登录，按 IP 限速 15 分钟 10 次 |
| POST | `/logout` | 退出并销毁会话 |
| GET | `/me` | 当前用户、所属工作区、配额配置 |
| POST | `/change-password` | 改密，旧会话全部失效 |
| GET | `/users` | 工作区成员列表 |
| POST | `/users` | 添加成员，需 owner / admin |

### 招聘记录 `/api/records`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 分页查询，支持 `q`、`stage`、`position`、`channel`、`sort` |
| POST | `/` | 批量写入，支持 `idempotencyKey` 与自动业务去重 |
| PATCH | `/:id` | 修改单条 |
| DELETE | `/:id` | 软删除单条 |
| POST | `/bulk-delete` | 批量软删除 |

### 简历 `/api/resumes`

结构与 records 一致，另有 `GET /:id` 返回含原文的完整详情。

### AI 抽取 `/api/extract`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/text` | 文本 → 结构化招聘记录 |
| POST | `/resume` | PDF → 结构化简历 |
| GET | `/status` | AI 是否可用，供前端提前提示 |

### 看板 `/api/dashboard`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/?days=30` | 聚合统计 |
| GET | `/activity` | 最近 50 条操作记录 |

### 运维

`GET /api/health` 返回服务状态，可用于探活。

---

## 数据模型

| 表 | 说明 |
| --- | --- |
| `workspaces` | 工作区（租户） |
| `users` | 用户，归属某个工作区，角色 owner / admin / member |
| `sessions` | 会话，存 token 的 sha256 |
| `records` | 招聘记录，带 `workspace_id`，软删除 |
| `resumes` | 简历，带 `workspace_id`，软删除，保留原文 |
| `ai_usage` | 每次 AI 调用的计量，配额判定依据 |
| `audit_logs` | 操作留痕 |

所有业务表都带 `workspace_id`，查询条件在数据访问层强制拼接，跨租户读取在 SQL 层面不可能发生。

---

## 安全设计

- **口令**：scrypt 加盐哈希，固定时间比较；强度要求至少 8 位且覆盖两类字符
- **会话**：Cookie 存随机 token，服务端只存 sha256；HttpOnly + SameSite=Lax，生产环境加 Secure
- **防爆破**：登录按 IP 限速；用户不存在与口令错误返回同一文案，避免账号枚举
- **租户隔离**：所有查询强制带 `workspace_id`
- **权限**：写操作按角色收敛；敏感动作写审计
- **输入校验**：所有写接口过 zod，长度、枚举、格式都在边界拦住
- **限流**：AI 接口三层配额（用户 / 工作区 / 平台）+ 短窗口限速；全站接口另有兜底限流
- **密钥**：只从环境变量读取，不落库不入库；`.env` 已在 `.gitignore` 中
- **错误**：未知异常统一 500 且不返回堆栈，日志里带 `requestId` 可回溯
- **响应头**：helmet 默认策略 + 收敛后的 CSP

---

## 测试

```bash
npm test
```

21 个接口级用例，覆盖：未登录访问、错误口令不泄露账号存在性、参数校验、分页与筛选、幂等写入、幂等键超长截断回归、业务去重、AI 未配置降级、跨租户隔离、软删除、批量删除边界、看板聚合、审计留痕、简历去重、改密后旧会话失效、成员权限、结构化 404、健康检查、未登录首页跳转、数据库路径解析、个人当日用量。

测试使用独立临时数据库，不污染开发数据。

---

## 常见故障

### 启动报 NODE_MODULE_VERSION 或 ABI 不匹配

现象：`npm install` 一切正常，`npm start` 直接退出，日志里出现 `better_sqlite3.node was compiled against a different Node.js version`。

原因：这台机器上有两个 Node。装依赖用的那个和真正跑起来的那个不是同一个。`better-sqlite3` 是原生模块，必须与运行它的 Node 主版本一致。Windows 上尤其常见，因为包管理器给的 `node` 可能是个包装脚本，而 `node.exe` 直接指向另一个安装目录。

排查：

```bash
where node          # 看有几种 node，按顺序取第一个
node -v
node -p "process.versions.modules"   # 当前 ABI
```

修复：用你准备长期运行的那个 node 重装依赖。

```bash
npm rebuild better-sqlite3
# 或
rm -rf node_modules && npm install
```

启动失败时程序会直接把这句原因和三条处理办法打出来，不用去翻堆栈。

### 数据重启后没了

检查 `DB_FILE` 指向的位置是否在持久化卷上。云平台每次重新部署会重建容器，容器内的临时磁盘会清空。把 `DB_FILE` 指到平台的持久化目录即可。

### 登录后一直跳回登录页

生产环境 Cookie 带 `Secure` 标记，只有 HTTPS 才会被浏览器保存。用 http 访问就会出现登录成功但仍显示未登录。给它配上 HTTPS，或临时把 `NODE_ENV` 设成 `development` 验证功能。

---

## 部署

### 通用要求

1. 设置 `NODE_ENV=production`
2. 设置 `SESSION_SECRET`（随机 48 字节以上）
3. `DB_FILE` 指向持久化卷，否则每次重建容器都会清空数据
4. 反代后设 `TRUST_PROXY=true`
5. 配置 `BOOTSTRAP_ADMIN_PASSWORD` 完成首次初始化，之后可移除

生成会话密钥：

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

### 反向代理

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

### 备份

停写后直接复制 `DB_FILE` 及其 `-wal`、`-shm` 文件即可，或用 `sqlite3 app.db ".backup backup.db"` 在线备份。

### 若要横向扩展

当前实现按单实例设计。扩展到多实例需要三处替换：数据库换 Postgres、会话改存 Redis、配额计数改原子操作（如 Redis 计数器）。路由层与业务逻辑无需改动。

---

## 从 v1 演示版到 v2 的改动

v1 是可以跑通的演示，但在真实使用前有几处必须修的地方。逐条对应：

**数据完整性**

- JSON 文件读写改为 SQLite + 事务。原实现的 read-modify-write 在并发下会互相覆盖，两个人同时保存就会丢数据。
- 数据落持久化存储，容器重启不再清空。
- 引入幂等键与业务去重，重复点击、前端重试、同一条进展被反复导入都不会产生重复记录。
- 删除改为软删除，误删可追溯。

**多用户**

- 增加工作区与用户体系。原实现所有访客共享一份数据，任何人可以删掉所有人的记录。
- 所有查询强制带租户条件，跨租户读取在 SQL 层不可能发生。
- 增加角色与权限，成员管理有门槛。

**成本控制**

- 配额计量落库，重启不再清零。
- 三层配额（用户 / 工作区 / 平台）加短窗口限速，替代单一 IP 计数。
- 每次调用记录耗时、字数、成败，看板可见失败次数。

**稳定性与可运维**

- 配置集中在启动时校验：生产环境缺 `SESSION_SECRET` 直接拒绝启动，而不是跑起来后在请求里报错。
- 结构化日志替代 `console.log`，每条带 `requestId`，出问题能捞出完整链路。
- 统一错误出口，未知异常不泄露堆栈。
- 优雅退出：先停止接收新请求，再关数据库，避免写入中途被切断。
- 捕获 `unhandledRejection` 与 `uncaughtException`，进程异常退出有留痕。

**体验**

- 抽取结果可逐字段编辑后再入库。
- 表格分页、搜索、筛选、排序，不再一次性拉全表。
- 看板聚合放到服务端，前端不再拉全量数据自己 reduce。
- AI 不可用时提前提示，而不是点了按钮才报错。
- 扫描件 PDF 有明确指引；PDF 页数与文本量有上限，避免超大文件拖垮进程。

**工程**

- 424 行的单文件拆成 config / db / routes / services / middleware，职责边界清晰。
- 所有写接口过 zod 校验。
- 补 21 个接口级测试。
- 移除仓库里不该存在的运行时数据文件（`server/db.json`、`server/resumes.json`）。

---

## 说明

- 简历 PDF 仅支持带文字层的文件，扫描件需先 OCR，当前未内置。
- AI 抽取准确率取决于输入文本质量，界面提供人工确认环节作为兜底。
- 本项目使用 DeepSeek 接口，通过 `DEEPSEEK_BASE_URL` 与 `DEEPSEEK_MODEL` 可切换兼容 OpenAI 格式的其它服务。
