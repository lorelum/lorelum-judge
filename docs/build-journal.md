# Lorelum Judge v2 从 0 到 1 构建笔记与 Agent 设计手册

> **这份文档的用途**：记录从空目录开始一步步搭出「公开 PR 代码审查 Agent」的完整过程、每一步为什么这么做、背后涉及的软件工程与 AI Agent 领域知识，以及每个阶段的真实进度和验证记录。换新对话时，直接先读 [AGENTS.md](../AGENTS.md) 与本文件即可无缝续接。

---

## 一、为什么要推倒重来

旧仓库（`lorelum-judge`）在多轮迭代中积累了 7 个互相嵌套的包、JSON Schema 代码生成、多代协议信封、准备模型、补读恢复、残缺打捞、工作流沙箱等大量提前透支的抽象。结果出现三个根本问题：

1. **项目变成了黑盒**：核心逻辑（拉 PR → 给模型审 → 校验结果 → 展示报告）被埋在几十个文件下面，作者无法一眼看穿调用链。
2. **改一处动全身**：补丁叠补丁导致主链路越来越脆弱，准备阶段限流、单次大请求断流、前端体验割裂频发。
3. **缺少体验先行的约束**：很多机制是为假设中的复杂场景造出来的（例如发送前拦截二次确认、把思考开关和审查档位绑在特定模型名上），反而伤害了正常用户的核心体验。

因此决定在 `E:\lorelum-judge-v2` 从 0 重建：**保留真正经过验证的工程底线，砍掉所有当前用不上的重型包装，每个模块控制在几百行以内，逐阶段搭完、讲透、验证通过再进下一阶段。**

---

## 二、设计一个靠谱的代码审查 Agent，真正涉及哪 6 块领域知识

做 AI Agent 最容易掉进的坑，是以为“拼一段提示词 + 调一次大模型 API = Agent”。真正能让开发者放心使用的代码审查 Agent，核心功夫都在大模型外围的 6 块工程设计上：

### 1. 固定证据与防版本漂移（Evidence Grounding）
- **痛点**：GitHub PR 是活的，审查进行到一半作者可能又 push 了新提交。如果一边读旧文件、一边读新文件，模型给出的行号和结论就会张冠李戴。
- **工程解法**：所有读取必须锁死在不可变的提交指纹（`base`、`head`、`merge-base` 的 40 位 SHA）上；读取前和续跑前核对版本，发现变动立刻停下提示，绝不把新旧代码混在一起审。

### 2. 上下文工程与语义分治（Context Engineering & Chunking）
- **痛点**：
  - 把 60 个文件（80 万字符）硬塞进一次模型请求 → 极易触发限流、长时间无响应或中途断流；
  - 机械按字数硬切成十几卷 → `cache.ts` 和它调用的 `version.ts` 被拆到不同请求里，模型失去跨文件上下文，只能写出肤浅评论；
  - 让另一个“准备模型”先读一遍再决定怎么审 → 多了一次高风险模型调用，还没开始审就先撞 429。
- **工程解法**：**零模型前置画像 + 按模块目录与静态导入关系聚类**。不用模型，几秒内靠确定性规则就能分出「核心代码 / 测试 / 文档配置」，把互相引用的文件留在同一组主题里；小 PR 自然保持 1 组，大 PR 聚成少量有完整上下文的有界主题。

### 3. 结构化输出与确定性硬校验（Deterministic Verification）
- **痛点**：大模型本质是概率生成器，直接让它自由输出 Markdown 报告，很容易出现“编造不存在的文件名/行号”“没看到代码就瞎猜有 bug”“把代码风格偏好说成严重缺陷”。
- **工程解法**：**绝不把模型当作唯一真相源**。要求模型按严格 JSON 结构输出（每条问题必须带文件路径、起止行号、触发条件、实际后果、处理方向和引用的证据 ID），再由**确定性代码**逐条核对：这个文件确实送进去了吗？这几行确实在可见范围内吗？通过校验的条目才能进入报告，没通过的隔离进诊断，绝不污染结论。

### 4. 流式传输与可观测性（Streaming & Observability）
- **痛点**：现代推理模型（带思考过程）在吐出第一个正文字符之前，可能要内部思考几十秒到几分钟。如果客户端只等最终响应，界面就像卡死了一样，用户根本不知道是“正在思考”还是“网络早就断了”。
- **工程解法**：使用 SSE 流式协议，但**把底层传输指标（响应头到达、最近收到字节/事件的时间、是否已开始吐公开正文）和内容严格分离**。界面只展示真实连接心跳（不编造假进度条和假剩余时间），同时绝不把私有思考文本、原始响应体或 API 密钥写进日志。

### 5. 故障恢复、限流克制与覆盖诚实性（Resilience & Honest Coverage）
- **痛点**：审到第 3 组主题时撞到上游限流（HTTP 429）或断流，如果整轮报错清零，前面等出来的有效发现全白费；如果静默自动重试，只会进一步打爆上游并发额度；如果把失败的主题糊弄成“已审完”，会误导开发者把带 bug 的代码合进主干。
- **工程解法**：
  - 每组主题独立状态（`pending / running / completed / failed / cancelled`），一旦某组通过校验立刻增量展示并永久保留；
  - 遇到 429 立刻停下调度、**绝不自动重试**、按上游 `Retry-After` 在服务端入口做冷却拦截；
  - 提供「从中断处继续」复用已拉取的固定快照，只补跑未完成主题，不重拉 GitHub；
  - 覆盖统计严格区分「已采集文件数」和「已通过校验审查的文件数」，失败或跳过的主题计 0 覆盖。

### 6. 人机交互与授权边界（Human-in-the-Loop & Trust Boundaries）
- **痛点**：弹窗确认太多会打断心流（比如每次贴 PR 都要先点预检、看完字符数再确认）；反过来如果毫无边界，又可能未经同意就把密钥或本地文件发到外部。
- **工程解法**：
  - **高频低风险操作做减法**：输入框已明确显示当前模型与接收方，用户贴 PR 点发送 = 授权本次公开 PR 审查，零拦截直接开审；
  - **高风险与隐私边界守死**：API 密钥和 GitHub Token 只存进程内存不落盘；审后追问只带当前固定版本的审查报告，绝不私自读本地磁盘代码；静态代码审查结论绝不自动授予写文件、commit、push 或合并权限；
  - **辅助能力绝不拖垮主功能**：本机诊断日志写盘失败时安静降级，主审查和报告照常交付。

---

## 三、开发协作与架构评审约定

- **规范先行**：遵循《产品方案与规格编写通用准则》，凡是影响用户体验或外部契约的改动，先在 `openspec/changes/<name>/` 写齐「产品体验说明」「正式验收规矩 Spec」「开发设计」「任务拆解」，草稿验收前绝不提前放进 `openspec/specs/` 或对外文档。
- **逐阶段推进**：每个阶段完成后记录本笔记，确认清晰可控后再进入下一阶段。
- **复杂后端架构的双视角审查**：进入核心审查引擎（阶段 4）和本机服务/并发状态机（阶段 5）等较复杂的后端设计时，可额外调用外部模型（GPT）做架构与边界独立评审，再按“最直接、零黑盒”原则筛选采纳真正有价值的改进。

---

## 四、8 阶段路线总进度

| 阶段 | 内容 | 状态 | 记录日期 |
| --- | --- | --- | --- |
| **阶段 0** | Monorepo 基础设施、边界检查、OpenSpec 目录与统一 `validate` 门禁 | **已完成** | 2026-12-12 |
| **阶段 1** | 按准则编写 MVP 的 OpenSpec（产品体验说明 + 正式验收规矩 + 设计 + 任务） | 待开始 | — |
| **阶段 2** | 模块 1：PR 取材与零模型画像（`packages/core/src/source/`） | 待开始 | — |
| **阶段 3** | 模块 2：模型通道与真实流式心跳（`packages/core/src/model/`） | 待开始 | — |
| **阶段 4** | 模块 3：语义主题审查引擎、硬校验与四层同源报告（`packages/core/src/review/`） | 待开始 | — |
| **阶段 5** | 模块 4：本机 HTTP/SSE 服务、断点续跑与独立诊断后端（`apps/workspace/src/server/`） | 待开始 | — |
| **阶段 6** | 模块 5：面向开发者的前端工作区与诊断抽屉（`apps/workspace/src/web/`） | 待开始 | — |
| **阶段 7** | 两阶段真环境验收（本地可控真浏览器 + 授权真模型）与正式文档归档 | 待开始 | — |

---

## 五、阶段 0 详细复盘：Monorepo 基础设施（2026-12-12）

### 为什么需要 Monorepo，但只建 2 个包？
- **为什么要分包**：核心审查引擎（`packages/core`）是纯逻辑，不该知道什么是浏览器、按钮或 HTTP 端口；应用层（`apps/workspace`）负责把核心能力包装成本机服务和网页。拆成两个包后，未来如果要加命令行工具或 CI 机器人，直接复用 `@judge/core` 就行，不用从界面代码里往外抠逻辑。
- **为什么只建 2 个包（不建 7 个）**：没有真实消费者时，提前拆 `protocol`、`runtime`、`testing` 只会制造大量转发文件和维护负担。只有一条单向依赖：`apps/workspace` → `packages/core`。

### 关键工程配置与背后的知识点
1. **统一工作区（`package.json` 的 `workspaces: ["packages/*", "apps/*"]`）**
   - 根目录一把 `bun.lock` 管全仓，只需在根目录跑一次 `bun install`；`@judge/workspace` 通过 `"@judge/core": "workspace:*"` 直接引用同仓核心包，无需发布到 npm。
2. **`NodeNext` 模块解析 + `exports` 双出口（`packages/core/package.json`）**
   - `tsconfig.base.json` 开启 `module: "NodeNext"` 和 `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`，逼迫代码从第一行就处理数组越界和 `undefined`，并保证编译产物是标准的现代 ESM（必须写 `.js` 导入后缀）。
   - `packages/core/package.json` 的 `exports` 同时声明：
     - `"bun": "./src/index.ts"`：让 `bun test` 直接跑最新源码，改完立刻测；
     - `"types": "./dist/index.d.ts"` 与 `"default": "./dist/index.js"`：让 `tsc` 类型检查和真实 Node.js 运行时消费编译后的产物。
3. **为什么 `validate` 里 `build` 要排在 `typecheck` 之前？**
   - 这是阶段 0 实操验证出的真实细节：根 `tsc --noEmit` 检查 `@judge/workspace` 时，会按 `exports.types` 去找 `@judge/core/dist/index.d.ts`。如果还没编译就跑 `typecheck`，就会报找不到 `@judge/core`。把门禁顺序定为 `check:format → check:boundaries → build → typecheck → test`，既保证了先编出最新产物，又保证了后续类型检查和测试用的是完整闭环。
4. **自写 95 行包边界门禁（`scripts/check-boundaries.ts`）**
   - 不靠复杂插件，直接扫描源码里的 `import/export` 语句，守住三条红线：不允许反向依赖（`core` 引 `workspace`）、不允许用 `../../` 相对路径越出包目录偷引内部文件、不允许引用未在 `package.json` 声明的工作区包。
5. **OpenSpec 目录初始化（`openspec/`）**
   - 提前分好 `openspec/changes/`（草稿变更目录）和 `openspec/specs/`（验收通过后的正式规格库），与《产品方案与规格编写通用准则》第五条完全对齐。

### 阶段 0 产出清单
- 根配置：`.gitignore`、`package.json`、`tsconfig.base.json`、`tsconfig.json`、`biome.json`、`AGENTS.md`
- 边界脚本：`scripts/check-boundaries.ts`
- 规范目录：`openspec/README.md`、`openspec/changes/`、`openspec/specs/`
- 核心包骨架：`packages/core/{package.json,tsconfig.json,src/index.ts,test/smoke.test.ts}`
- 应用骨架：`apps/workspace/{package.json,tsconfig.json,src/index.ts,test/smoke.test.ts}`

### 阶段 0 实测验证记录（2026-12-12）
- `bun install`：安装 3 个开发依赖（`@biomejs/biome`、`typescript`、`@types/bun`），耗时 1.69s，通过。
- `bun run validate`：Biome 13 文件 0 错误 → 包边界检查通过（2 包）→ `@judge/core` 与 `@judge/workspace` 构建通过 → `tsc --noEmit` 0 错误 → `bun test` 2/2 通过（10ms）。
- `node --input-type=module -e "import { workspaceInfo } from './apps/workspace/dist/index.js'; console.log('Node ESM:', workspaceInfo());"`：输出 `{ app: '@judge/workspace', coreVersion: '0.1.0' }`，真实 Node ESM 加载通过。
- `openspec list`：正常识别 `openspec/` 目录（`No active changes found.`）。

---

## 六、换新对话如何无缝续接

如果以后新开一个对话继续开发本项目，只需告诉接手 Agent：
> “请先阅读 `E:\lorelum-judge-v2\AGENTS.md`、`E:\lorelum-judge-v2\docs\build-journal.md` 以及 `E:\lorelum-judge-v2\openspec\` 下当前进行中的变更目录，然后按路线图继续下一个阶段。”
