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

## 二、设计一个靠谱的代码审查 Agent：通用 Agent 概念与本项目模块对照

做 AI Agent 最容易掉进的坑，是以为“拼一段提示词 + 调一次大模型 API = Agent”，或者盲目把“自主规划、长期记忆、多智能体”全堆进来。真正能让开发者放心使用的代码审查 Agent，核心在于**分清哪些环节该交给大模型，哪些环节必须用确定性代码锁死**。

### 通用 Agent 六大部件 ↔ 本项目 5 个代码模块

| 通用 Agent 部件 | 对应本项目模块 | 我们的设计取舍（以及为什么不套流行模板） |
| --- | --- | --- |
| **1. 感知与工具（Perception & Tools）** | 模块 1：`core/source/` | **确定性宿主先取材**，不把 GitHub API 丢给模型用 ReAct 循环自己翻——避免多轮限流、漏读文件和版本撕裂 |
| **2. 规划（Planning）** | 模块 1 + 3：`classify.ts` & `themes.ts` | **零模型确定性规划**（目录 + 静态导入聚类），彻底砍掉旧版的“准备模型”，0 延迟、0 限流、100% 可复现 |
| **3. 推理与护栏（Reasoning & Guardrails）** | 模块 2 + 3：`model/`、`prompt.ts`、`verify.ts`、`report.ts` | 模型只当**受约束的结构化分析节点**；外围用确定性代码硬校验文件路径与行号（Generate → Verify → Reduce），不额外调第二遍大模型做总结 |
| **4. 记忆与状态（Memory & State）** | 模块 4：`server/state.ts` + `runner.ts` + `diagnostics.ts` | **只留 3 层边界清晰的状态，故意不做跨 PR 长期向量记忆**，防止历史结论串台引发幻觉 |
| **5. 控制环路与容错（Control Loop）** | 模块 2 + 4：`model/client.ts` + `server/runner.ts` | 显式有限状态机 + 实时脱敏心跳 + 429 冷却熔断 + 断点续跑，**绝不死循环自动重试** |
| **6. 人机协同（Human-in-the-Loop）** | 模块 5：`apps/workspace/src/web/` | 零拦截直发 + 增量呈现 + 随时 Esc 熔断 + 只读审查与改代码权限严格隔离 |

### 三层记忆（Memory）边界设计（后续扩展新功能的判断标尺）

在代码审查场景下，记忆绝不是越多越好。本项目严格划分三层状态，明确规定谁能进 Prompt、谁绝不能进 Prompt：

1. **工作记忆（Working Context，单主题生命周期）** — `core/review/prompt.ts`
   - 只放当前这一组主题的固定版本源码、行号与本轮用户排查焦点；主题结束后即释放，不把上组主题的正文滚进下一组，防止上下文腐烂（Context Rot）和请求膨胀。
2. **会话断点与报告记忆（Session State，进程内存生命周期）** — `workspace/server/state.ts`
   - 保存两样东西：① 当前 PR 的固定快照与各主题完成表（支撑 429/断流后的**断点续跑**，补跑时不重拉 GitHub）；② 当前 PR 已通过校验的四层报告摘要（支撑**审后追问**）。一旦切换模型或发起新 PR 审查立即失效清空，绝不跨 PR 串台，也绝不偷读本机磁盘文件。
3. **运行审计记录（Audit Log，磁盘持久化，最多 20 条）** — `workspace/server/diagnostics.ts`
   - 只存脱敏运行元数据（PR 标题、时间、模型名、耗时、HTTP 状态、请求 ID、状态徽章），**只给人类在「诊断」抽屉排障使用，永远不喂回给模型当记忆**。

### 背后最核心的 6 块工程领域知识

1. **固定证据与防版本漂移（Evidence Grounding）**：所有读取锁死在 `base`、`head`、`merge-base` 40 位 SHA 上，并校验 Git blob SHA-1 与读取前后版本一致性；中途有新提交立刻停下提示，绝不混审新旧代码。
2. **上下文工程与语义分治（Context Engineering & Chunking）**：大请求会断流、按字数机械切会断调用链；靠零模型分类与同包相对导入聚类，既把请求控制在安全体积内，又保留跨文件上下文。
3. **结构化输出与确定性硬校验（Deterministic Verification）**：绝不把模型当唯一真相源；要求模型吐严格 JSON，用确定性代码核对文件是否在可见清单、行号是否在真实范围内，不合法直接拒收。
4. **流式传输与可观测性（Streaming & Observability）**：推理型模型在首字前常静默思考几十秒；通过只读脱敏计数器回调实时推送连接心跳（不编造假百分比或 ETA，不泄露私有 `reasoning_content` 与密钥）。
5. **故障恢复、限流克制与覆盖诚实性（Resilience & Honest Coverage）**：429 立刻停机绝不自动重试、服务端入口守住 `Retry-After` 冷却；保留已完成主题卡片；覆盖统计严格区分「已采集」与「已通过校验审查」，失败主题计 0 覆盖。
6. **人机交互与授权边界（Trust Boundaries）**：高频只读操作做减法（可见接收方下点击发送即授权）；高敏凭据只存进程内存；写代码/提交/合并严格隔离，静态审查绝不自动授权交付；辅助能力（如本机日志写盘）失败安静降级不拖垮主流程。

> **后续研究新功能的自检标尺**：每当考虑新增能力（例如修改建议、审后按需补读源码、跨文件调用检索）时，都用上述 6 个维度先问三句：① 这件事能否用确定性代码做，还是必须花一次模型调用？② 新增的记忆/上下文生命周期多长，会不会污染别的任务？③ 如果这一步中途失败，已有成果能不能保住、下一步怎么收场？

---

## 三、开发协作与架构评审约定

- **规范先行**：遵循《产品方案与规格编写通用准则》，凡是影响用户体验或外部契约的改动，先在 `openspec/changes/<name>/` 写齐「产品体验说明」「正式验收规矩 Spec」「开发设计」「任务拆解」，草稿验收前绝不提前放进 `openspec/specs/` 或对外文档。
- **逐阶段推进**：每个阶段完成后记录本笔记，确认清晰可控后再进入下一阶段。
- **复杂后端架构的双视角审查**：进入核心审查引擎（阶段 4）和本机服务/并发状态机（阶段 5）等较复杂的后端设计时，可额外调用外部模型（GPT）做架构与边界独立评审，再按“最直接、零黑盒”原则筛选采纳真正有价值的改进。

---

## 四、8 阶段路线总进度

| 阶段 | 内容 | 状态 | 记录日期 |
| --- | --- | --- | --- |
| **阶段 0** | Monorepo 基础设施、边界检查、OpenSpec 目录与统一 `validate` 门禁 | **已完成（commit `eeca810`）** | 2026-12-12 |
| **阶段 1** | 按准则编写 MVP 的 OpenSpec（产品体验说明 + 正式验收规矩 + 设计 + 任务） | **已完成（commit `9bdfd5a`）** | 2026-12-14 |
| **阶段 2** | 模块 1：PR 取材与零模型画像（`packages/core/src/source/`） | **已完成（commit `2abeb63`）** | 2026-12-14 |
| **阶段 3** | 模块 2：模型通道与真实流式心跳（`packages/core/src/model/`） | **已完成（commit `59364f8`）** | 2026-12-14 |
| **阶段 4** | 模块 3：语义主题审查引擎、硬校验与四层同源报告（`packages/core/src/review/`） | **已完成（commit `d59b08c`）** | 2026-12-14 |
| **阶段 5** | 模块 4：本机 HTTP/SSE 服务、断点续跑与独立诊断后端（`apps/workspace/src/server/`） | **已完成（commit `853e4d7`）** | 2026-12-14 |
| **阶段 6** | 模块 5：面向开发者的前端工作区与诊断抽屉（`apps/workspace/src/web/`） | **已完成（commit `0176167`）** | 2026-12-14 |
| **阶段 7** | 两阶段真环境验收（本地可控真浏览器 + 授权真模型）与正式文档归档 | **阶段 7.1 通过（待 7.2 授权真模型验收与归档）** | 2026-12-14 |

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

### 阶段 0 实测验证记录（2026-12-12，commit `eeca810`）
- `bun install`：安装 3 个开发依赖（`@biomejs/biome`、`typescript`、`@types/bun`），耗时 1.69s，通过。
- `bun run validate`：Biome 13 文件 0 错误 → 包边界检查通过（2 包）→ `@judge/core` 与 `@judge/workspace` 构建通过 → `tsc --noEmit` 0 错误 → `bun test` 2/2 通过（10ms）。
- `node --input-type=module -e "import { workspaceInfo } from './apps/workspace/dist/index.js'; console.log('Node ESM:', workspaceInfo());"`：输出 `{ app: '@judge/workspace', coreVersion: '0.1.0' }`，真实 Node ESM 加载通过。
- `openspec list`：正常识别 `openspec/` 目录（`No active changes found.`）。

---

## 六、阶段 1 详细复盘：按规范立 MVP 文档（2026-12-14）

### 为什么写第一行业务代码前，要把文档拆成 4 份？
很多 AI 项目写成黑盒，不是代码能力差，而是**需求、验收标准、实现设计混成一锅粥**：
- 如果只写一份技术方案，产品体验里的断层（比如 429 冷却期按钮怎么显示、审完页面滚到哪里、双滚动条谁管）全靠开发临场猜；
- 如果把实现细节（类名、文件结构、切分算法）写进验收规格，以后想换更好的实现，规格就全废了；
- 如果把未拍板的远期功能（比如修改建议、本地自动改代码）塞进 MVP 规格，后续接手的人或 AI 就会当真需求顺手做进去，导致范围失控。

因此阶段 1 严格按《产品方案与规格编写通用准则》在 `openspec/changes/public-pr-review-mvp/` 落了 4 份各司其职的草稿（草稿期绝不提前放进 `openspec/specs/` 或对外文档）：

1. **[product-experience.md](../openspec/changes/public-pr-review-mvp/product-experience.md)（写给人看）**
   - 完整走通 7 件事：从冷启动到审后追问的连贯主路径、5 份真实界面与文案样板（零抽象概括）、7 种不同用户情形对比、6 类真实故障三要素收场（看到什么 / 原数据是否完好 / 唯一明确下一步）、默认值与授权边界、本期刻意不做项（如强制预检确认屏、修改建议与自动改代码留作后续独立变更），以及两阶段真实浏览器验收路径。
2. **[specs/public-pr-review/spec.md](../openspec/changes/public-pr-review-mvp/specs/public-pr-review/spec.md)（写给开发和测试看）**
   - 严格守住“只定外面能看到的，不管里面怎么造的”检验法：零内部类名/文件名/算法细节；明确标注阶段 0 无既有业务能力、以下全部为 MVP 新增承诺；共 7 组 `SHALL` 能力、21 个可直接判定对错的 `WHEN / THEN` 场景。
3. **[proposal.md](../openspec/changes/public-pr-review-mvp/proposal.md) & [design.md](../openspec/changes/public-pr-review-mvp/design.md)（写给开发看）**
   - 把整个系统压到清晰的 5 模块结构：`packages/core` 下 `source / model / review` 三块，`apps/workspace` 下 `server / web` 两块；同时标出阶段 4（核心审查引擎）与阶段 5（本机并发/安全服务）两个引入 GPT 独立后端架构评审的节点。
4. **[tasks.md](../openspec/changes/public-pr-review-mvp/tasks.md)（按阶段推进的 22 项任务清单）**
   - 直接与阶段 2 到阶段 7 逐项对应，每做完一个模块就地勾选并验证。

### 阶段 1 实测验证记录（2026-12-14，commit `9bdfd5a`）
- `openspec list`：识别到 `public-pr-review-mvp`（`0/22 tasks`）。
- `openspec validate public-pr-review-mvp --type change --strict`：`Change 'public-pr-review-mvp' is valid`。
- `bun run validate`：全仓格式、边界、构建、类型检查与测试全部通过。

---

## 七、阶段 2 详细复盘：模块 1 — PR 取材与零模型画像（2026-12-14）

### 这个模块在 Agent 架构里管什么？
它承担 **感知层（Perception）+ 前置确定性规划输入**：在调用任何大模型之前，把一个动态变化、可能含二进制/大文件/私有库的 GitHub PR，收敛成一份**不可变、可校验、已分类、带静态引用关系的本地快照（`PrSnapshot`）**。

### Git 底层核心名词速查（模块 1 为什么用 `tree + blob + merge-base`）
- **`blob`（文件正文快照）**：单个文件的纯内容，Git 用 `sha1("blob <字节数>\0<内容>")` 算 40 位指纹；内容改一个空格指纹就变，同一指纹的内容永远不可变。
- **`tree`（目录清单）**：不存代码正文，只记录「文件路径 → `blob` 指纹」的目录表；对比旧 `tree` 和新 `tree` 就能确定性找出全部新增/修改/删除文件。
- **`commit`（提交快照）**：指向唯一一棵根 `tree` 的提交记录。
- **`merge-base`（共同祖先）**：PR 分支从目标分支（`base`）分叉出来的那次提交；对比 `merge-base` 和 `head`（而不是直接比 `base` 和 `head`），才不会把别人后来合进 `main` 的无关提交误算进本 PR。

### 关键工程设计与防坑点
1. **严格 URL 入口校验（`parsePublicPrUrl`）**
   - 只接受 `https://github.com/<owner>/<repo>/pull/<正整数>`，自动兼容并剥离 `/files`、`/commits`、`?w=1`、`#discussion_r123`，同时拒绝非 github 域名、带 `user:pass@` 凭据的链接以及 `..` 路径穿越。
2. **锁定固定版本 + 双重版本漂移核验（`fetchPublicPrSnapshot`）**
   - 先拉 PR 元数据，**硬性校验基础仓库和来源仓库都为 `private === false`**；
   - 再拉 `compare/{base}...{head}` 确定精确 `mergeBaseSha`（支持跨 fork 的 `owner:sha` 语法）；
   - 按 `mergeBaseSha` 与 `headSha` 拉取两侧完整递归树，逐路径比对 `sha` 与 `mode` 找出全部 `added / modified / deleted` 文件，**立刻通过 `onOverview` 回调发出零模型快速画像**（不需等正文下完）；
   - 通过 **6 路有界并发**按不可变 blob SHA 拉取源码，并用原始槽位收集确保输出顺序 100% 确定性（不依赖网络返回先后）；
   - 读取全部文件后**再拉一次 PR 元数据核对 `headSha` 与 `baseSha`**——只要读取期间作者 push 了新提交，立刻抛出 `SourceError("version_changed", { oldHead, newHead })`，绝不把新旧版本拼在一起送给模型。
3. **Git Blob SHA-1 完整性校验与诚实遗漏记录**
   - 每个从 `/git/blobs/{sha}` 拿回来的文件内容，用 `sha1("blob " + byteLength + "\0" + bytes)` 现场复算一次，防内容篡改或损坏（`integrity_mismatch`）；
   - 遇到二进制文件（含 NUL 字节 / 非 UTF-8）、超过单文件上限（默认 256 KB）或超过文件数上限（默认 150 个）的文件，**绝不静默丢弃、也不拖垮整轮读取**，而是统一写入 `snapshot.omitted` 并附清晰中文原因，保证后续报告的覆盖率数字绝对诚实。
4. **零模型分类与静态导入扫描（`source/classify.ts`）**
   - 确定性分为 `core / test / docs_config`，提取稳定的 `moduleKey`（例如 `packages/engine/src/query/cache.ts` → `packages/engine/query`），并用轻量正则解析相对导入路径，为阶段 4 的“按模块与调用链聚合主题”铺平道路。
   - 特别注意 `countLines`：末尾的单个换行符不额外算空行，确保后续模型行号硬校验与编辑器看到的行号完全一致。

### 阶段 2 产出文件
- [packages/core/src/types.ts](../packages/core/src/types.ts)：全核心共享纯类型（PR 快照、主题、四层报告，零框架/SDK 依赖）。
- [packages/core/src/source/classify.ts](../packages/core/src/source/classify.ts)：零模型分类、模块键提取、静态相对导入扫描与精确行数统计。
- [packages/core/src/source/github.ts](../packages/core/src/source/github.ts)：固定版本 GitHub PR 取材器与结构化 `SourceError`。
- [packages/core/test/source.test.ts](../packages/core/test/source.test.ts)：10 项离线单测（覆盖 URL 规范化/拦截、分类与导入、双侧变更与超限/二进制归入 `omitted`、私有库拒收、404 与配额耗尽区分、SHA-1 篡改拦截、版本漂移拦截）。
- [scripts/demo-source.ts](../scripts/demo-source.ts)：终端演示脚本（`bun run scripts/demo-source.ts <公开 PR 链接>`），几秒内直观看到零模型 PR 画像。

### 阶段 2 实测验证记录（2026-12-14，commit `2abeb63`）
- `bun run validate`：Biome 18 文件 0 错误 0 警告 → 包边界检查通过（2 包）→ 两包构建通过 → `tsc --noEmit` 0 错误 → `bun test` 12/12 通过（43 断言，43ms，含乱序并发保序与早于正文触发 `onOverview` 校验）。
- 真实公开 PR 实测（`scripts/demo-source.ts`，零模型调用）：
  - 小 PR `lorelum/lorelum#314`（1 文件）：5.22 秒（7 次 GitHub API）。
  - 大 PR `lorelum/lorelum#272`（62 文件，94 次 GitHub API）：优化前串行耗时 **47.22 秒**；接入早期 `onOverview` + 6 路有界并发后，**4.14 秒**即输出完整 PR 画像，全部 62 文件正文采集压缩至 **12.27 秒**（提速近 4 倍）。
- `openspec validate public-pr-review-mvp --type change --strict`：通过（`4/22 tasks`）。

---

## 八、阶段 3 详细复盘：模块 2 — 模型通道与真实流式心跳（2026-12-14）

### 这个模块在 Agent 架构里管什么？
它承担 **推理传输层（Model Transport）+ 可观测心跳（Observability）+ 限流熔断底层（Rate-Limit Control）**。它不关心什么是 PR、代码或审查报告，只负责一件事：**把消息安全地送给大模型，把回复完整、干净、可观测地接回来，出了任何网络/流/限流故障都如实定性并立刻停手**。

### 底层核心名词速查（模块 2 为什么这么设计）
- **SSE（Server-Sent Events，服务端推送事件流）**：大模型生成回复像打字一样一个词一个词吐出来；SSE 就是服务器保持一条 HTTP 连接不断，每吐出一小段就发一条以 `data: ...` 开头、空行（`\n\n`）结尾的事件帧，最后发一条 `data: [DONE]` 表示正常结束。
- **`: keep-alive` 保活注释帧**：很多推理型模型在吐出第一段正文之前，会先在后台安静“思考”几十秒。网关为了不让连接超时，会定期发以冒号 `:` 开头的注释行保活。解码器必须合法忽略它，既不能当成报错，也不能伪造正文。
- **`reasoning_content`（私有思考内容）**：推理模型在 SSE 里会附带内部思考过程字段。按安全与产品边界，我们只读取公开正文 `delta.content`，**绝不把私有思考原文暴露到心跳、日志或界面**；但思考期间每收到一个 SSE 帧仍会递增 `sseEventCount` 心跳，所以前端依然能明确告诉用户“连接活着、模型正在思考”，彻底消灭“页面卡死几十秒不知道活没活”的黑盒感。
- **HTTP 429 与 HTTP 200 响应体限流（`rate_limit_error`）**：标准限流会直接返回 HTTP 429 并可能附带 `Retry-After` 秒数；但部分兼容网关会先回 HTTP 200（SSE）把连接建起来，几十秒后才在流里塞一条 `{"error":{"code":"rate_limit_error"}}` 报告并发已满。客户端两条路径都会统一归类为 `rate_limited`，保留 `requestId` 和 `retryAfterSeconds`。

### 关键工程设计与防坑点
1. **严格零自动重试（尤其对 429）**：
   - 客户端层遇到任何限流或错误都**立刻抛出结构化 `ModelClientError`，绝不在内部偷偷重发**。自动重试不仅会打爆服务商并发额度、延长冷却，还会让用户完全搞不清发了几次请求；冷却等待与断点续跑统一交由阶段 5 的服务端状态机按用户指令控制。
2. **分片 UTF-8 与未封口帧安全（`model/sse.ts`）**：
   - 网络分包可能把一个 3 字节中文字符硬拆在两个 TCP 包里；`readUtf8Stream` 用流式 `TextDecoder("utf-8", { fatal: true })` 拼接并守住 8 MB 响应上限；
   - 只要在拿到 `[DONE]` 和 `finish_reason` 之前连接中断，一律判为 `stream_broken`，**绝不把半截回复当成成功交给下游**；
   - 流提前结束（如拿到 `[DONE]`、取消或报错）时在 `finally` 里主动 `reader.cancel()`，避免残留未关闭的 HTTP 连接占着上游并发名额。
3. **只读脱敏心跳与凭据防漏（`model/client.ts`）**：
   - `onHeartbeat` 只吐阶段（`headers / chunk / sse_event / public_text`）和纯数字计数（`bytesReceived / sseEventCount / publicTextChars`），不含正文、思考原文或 API 密钥；
   - 端点 URL 拒绝内嵌 `user:pass@` 和查询参数；即使上游在 `x-request-id` 里意外回显了密钥片段，也会被脱敏过滤器拦掉。
4. **独立思考模式与单响应 JSON 兼容**：
   - `thinkingMode`（`"default" | "disabled"`）完全独立于审查档位，不跟特定模型名写死绑定；
   - 某些兼容网关即使挂着 `text/event-stream` 头也会直接吐一整段 JSON；通道会通过首段非空白字符自动切换为整段 JSON 解析，**复用同一条响应流，绝不重发第二次请求**。

### 阶段 3 产出文件
- [packages/core/src/model/sse.ts](../packages/core/src/model/sse.ts)：严格 UTF-8 流式解码器与 SSE 帧解析器（含保活注释、防超大响应体与提前退出自动关流）。
- [packages/core/src/model/client.ts](../packages/core/src/model/client.ts)：OpenAI-compatible 流式/JSON 客户端、只读脱敏心跳与结构化 `ModelClientError`。
- [packages/core/test/model.test.ts](../packages/core/test/model.test.ts)：8 项离线单测（端点校验、中文跨分片 UTF-8 + 思考静默期心跳不泄密、`thinkingMode=disabled` 与整段 JSON 兼容、HTTP 429 零自动重试与密钥过滤、HTTP 200 SSE `rate_limit_error`、中途断流拦截、401/超时/手动取消区分）。
- [scripts/load-local-env.ts](../scripts/load-local-env.ts) 与 [.env.example](../.env.example)：项目级本地 `.env` 显式读取器与模板（`.env` 已被 `.gitignore` 忽略；仅返回局部变量，不读不改系统/终端全局环境变量）。
- [scripts/demo-model.ts](../scripts/demo-model.ts)：终端三步模型体检脚本（显式读取项目根目录 `.env`，支持 `--model` 临时切模型，拒绝命令行明文传密钥，支持 `--no-dotenv` 隔离测试）。

### 阶段 3 实测验证记录（2026-12-14，commit `59364f8`）
- `bun run validate`：Biome 23 文件 0 错误 0 警告 → 包边界检查通过（2 包）→ 两包构建通过 → `tsc --noEmit` 0 错误 → `bun test` 20/20 通过（73 断言，73ms）。
- Node ESM 编译产物实测：`normalizeModelEndpoint('https://api.example.com/v1/')` 返回 `https://api.example.com/v1`，真实 Node ESM 加载通过。
- 本机回环四故障场景实测（`127.0.0.1` 真实 HTTP/SSE）：正常流式 + 思考停顿、HTTP 429 + `Retry-After`、HTTP 200 SSE 暗藏 `rate_limit_error`、中途断流四条链路全部精准定性，服务端请求计数 `1/1/1/1`（零自动重试）。
- 真实 OpenAI-compatible 推理模型直连体检（通过本地 gitignored `.env` 显式调用）：连接鉴权 / 思考期心跳 / SSE 完整封口 / 结构化 JSON 输出全部一次通过（总耗时 4.39s，`finish_reason=stop`）。
- `openspec validate public-pr-review-mvp --type change --strict`：通过（`7/22 tasks`）。

---

## 九、阶段 4 详细复盘：模块 3 — 语义主题审查引擎与四层同源报告（2026-12-14）

### 这个模块落地的 6 块 AI Agent 领域核心机制
如果说模块 1 是 **Perception（感知取材）**、模块 2 是 **Model Transport & Observability（推理传输与可观测）**，模块 3 则集中落地了生产级 Agent 的 6 块关键工程领域：

1. **Context Engineering & Dependency-Aware Chunking（上下文工程与依赖感知分块）** — `projection.ts`、`themes.ts`
   - 对抗 **Context Rot（长上下文注意力退化）** 与机械切块切断跨文件依赖：大文件改用 ±25 行上下文的 **Diff Hunk Projection** 并记录精确 `visibleRanges`；多模块 PR 用并查集 + 静态 `import` 边局部性排序（BFS）做 **Zero-LLM Deterministic Planning**；预算按包含系统提示词、PR 说明与 `focus` 的 **Compiled Context Budget** 核算，超限文件不静默截断，明文记入 `uncovered`。
2. **Prompt Steering & Epistemic Honesty（意图引导与认知诚实约束）** — `prompt.ts`
   - 用 **Structured Output Contract（单 JSON 契约）** 把输出变成可校验数据；用 **Explicit Steering** 置顶保留用户 `focus` 防 **Goal Drift**；通过允许空数组 `issues: []` 与独立 `authorDecisions` **Abstention Channel**，抑制大模型常见的凑数式过报（Over-reporting）。
3. **Grounding & Deterministic Guardrails（证据锚定与确定性护栏）** — `verify.ts`
   - 落地 **Generate-Then-Verify**：校验路径精确匹配（不做 `trim` 模糊折叠）且行号落入本主题实际展示的连续 `visibleRanges` 内；任一条目越界即触发 **Fail-Closed Rejection**（整组拒收、计 0 覆盖）；通过后由代码直接从固定快照截取原文作为 **Ground-Truth Quote**，不信模型复述。
4. **Map-Reduce Orchestration & Deterministic Reducer（分治归并编排与确定性归约）** — `execute.ts`、`report.ts`
   - Map 阶段每个主题为独立无状态推理节点（**Stateless Worker Invocation**）且严格串行（**Sequential Rate-Limit Control**）防并发打爆限流；Reduce 阶段故意不用二次 LLM 汇总，而用 **Deterministic Reducer** 做精准去重（位置重叠 + 标题一致才合并）、严重度排序、诚实覆盖核算与同源四层报告序列化。
5. **Checkpointing & Execution Identity（可恢复检查点与执行身份绑定）** — `execute.ts`
   - 支撑 **Durable Execution（断点续跑）**：`ReviewCheckpoint` 强制绑定 `snapshotKey + tier + planFingerprint + focus`，版本/档位/分组/关注点任一变化即失效拒收，防 **Stale State Reuse**；并在模型返回到提交前二次检查 `AbortSignal` 守住 **Cancellation Safety**。
6. **Scoped Session Memory（受限作用域会话记忆）** — `prompt.ts`（`buildFollowUpMessages`）
   - 防 **Memory Bleed（记忆串台）** 与历史无限膨胀：审后追问仅注入当前固定版本已校验报告 + 最近最多 8 条追问消息，并在指令中锁死未运行测试/未读本机磁盘边界。

### GPT（`gpt-6.2-sol` / `xhigh`）独立架构复审采纳记录
本阶段完成后按约定做了只读独立复审，共收 8 项有效发现（1 P1 / 6 P2 / 1 P3），全部核验为真实问题并已逐条修复加测：
1. **P1 续跑检查点身份绑定**：用绑定 `snapshotKey / tier / planFingerprint / focus` 的 `ReviewCheckpoint` 替代裸 `existingOutcomes`，跨版本或换计划复用直接拒绝，且续跑自动继承原 `focus`。
2. **P2 大文件远距离修改不丢旧侧**：LCS 超过 40 万单元时回退为同时展示新旧双侧全文，由单文件预算决定是否可审或归入 `uncovered`，绝不静默隐藏旧侧。
3. **P2 仅改 EOF 换行定位到末尾**：单独比较新旧末尾 `\n`，展示文件最后 20 行并明示换行变化，不再误标成文件头权限变更。
4. **P2 精准去重不误删独立缺陷/待确认**：问题去重同时要求位置重叠且标题一致，避免同位置两条不同 Bug 被误合并；待确认项按 `question + reason` 组合去重。
5. **P2 末次心跳取消竞态**：`callOpenAiModel` 返回后提交前复核 `signal?.aborted`，已取消绝不记为完成。
6. **P2 按真实编译后总字符控预算**：通过 `estimateThemePromptOverheadChars` 扣除系统提示、PR 说明与 `focus` 开销，实测每组真实消息总长严格不超过上限。
7. **P2 超限连通分量拆组保依赖局部性**：拆组前按静态导入边做确定性 BFS 排序，优先把直接调用方和被调方装进同一组。
8. **P3 精确路径匹配**：路径校验去掉 `trim()`，防止带尾空格的合法 Git 路径被折叠错配。

### 核心引擎 7 步全链路与排障速查表

```text
用户粘贴公开 PR 链接（+ 可选 focus）
  ▼ ① Perception（感知取材）：source/github.ts + classify.ts → 产出 PrSnapshot（错报 SourceError）
  ▼ ② Context Engineering（上下文规划 · 0 模型）：review/projection.ts + themes.ts → 产出带指纹的 ReviewPlan
  ▼ ③ Prompt Steering（意图与 JSON 契约）：review/prompt.ts → 产出单主题 Working Context
  ▼ ④ Model Transport（双协议流式 + 脱敏心跳）：model/client.ts + sse.ts → 错报 ModelClientError [code @ stage]
  ▼ ⑤ Deterministic Guardrails（确定性硬校验）：review/verify.ts → 错报 verify + sanitizedReasons（0 覆盖）
  ▼ ⑥ Map-Reduce & Checkpointing（串行归约 + 续跑）：review/execute.ts + report.ts → 产出四层报告 + ReviewCheckpoint
  ▼ ⑦ Scoped Memory（受限审后追问）：review/prompt.ts（buildFollowUpMessages）→ 仅限当前固定版本报告
```

| 现象 / 报错 | 对应环节 | 首选排查文件 |
| --- | --- | --- |
| PR 404 / 配额耗尽 / 版本漂移 / 漏文件 | ① Perception | `packages/core/src/source/github.ts`、`classify.ts` |
| 分组过碎/过大 / 文件归入 uncovered | ② Context Engineering | `packages/core/src/review/projection.ts`、`themes.ts` |
| 审得水 / 凑数 / 忽略 focus | ③ Prompt Steering | `packages/core/src/review/prompt.ts` |
| 一直等 / 404 / 401 / 429 / 断流 / 超时 | ④ Model Transport | `packages/core/src/model/client.ts`、`sse.ts`（看 `code @ stage` 与心跳计数） |
| 报 `invalid_json` / `invalid_evidence` / `truncated_output` | ⑤ Guardrails | `packages/core/src/review/verify.ts`（看 `sanitizedReasons`） |
| 问题误合并 / 覆盖率不对 / 续跑检查点不匹配 | ⑥ Map-Reduce & Checkpointing | `packages/core/src/review/execute.ts`、`report.ts` |
| 追问串台或越界脑补 | ⑦ Scoped Memory | `packages/core/src/review/prompt.ts`（`buildFollowUpMessages`） |

### 阶段 4 产出文件
- [packages/core/src/review/projection.ts](../packages/core/src/review/projection.ts)：行级 diff 投影、可见行区间记录与固定快照原文截取。
- [packages/core/src/review/themes.ts](../packages/core/src/review/themes.ts)：确定性语义主题聚类、导入局部性排序、编译预算装箱与计划指纹。
- [packages/core/src/review/prompt.ts](../packages/core/src/review/prompt.ts)：单主题审查 Prompt、开销估算与固定版本追问消息构造。
- [packages/core/src/review/verify.ts](../packages/core/src/review/verify.ts)：确定性 JSON / 路径 / 可见行区间硬校验。
- [packages/core/src/review/report.ts](../packages/core/src/review/report.ts)：跨主题去重排序、诚实覆盖统计与四层同源报告序列化。
- [packages/core/src/review/execute.ts](../packages/core/src/review/execute.ts)：顺序有界执行器、增量报告回调与身份绑定检查点续跑。
- [packages/core/test/review.test.ts](../packages/core/test/review.test.ts)：覆盖上述全部边界与 8 项复审回归测试。
- [scripts/demo-review.ts](../scripts/demo-review.ts)：模块 1+2+3 端到端终端演示脚本（显式读本地 `.env` 与本机 `gh` 登录态）。

### 阶段 4 实测验证记录（2026-12-14，commit `d59b08c`）
- `bun run validate`：Biome 31 文件 0 错误 0 警告 → 包边界检查通过（2 包）→ 两包构建通过 → `tsc --noEmit` 0 错误 → `bun test` **28/28 通过**（153 断言，189ms）。
- 模块 2 传输层顺手补齐的 3 项真机实测改进（均含离线回归单测）：
  1. **双协议支持（`wireApi: "chat_completions" | "responses"` + `reasoningEffort`）**：除 `/chat/completions` 外，同时原生支持 OpenAI `/responses` 流式与 JSON 响应（隔离 `response.reasoning_summary_text.delta`，识别 `response.incomplete` 与 `response.failed`）。
  2. **静默超时与总上限分离（`idleTimeoutMs` vs `timeoutMs`）**：只要流持续收到字节或 SSE 帧就重置 `idleTimeoutMs`，避免误杀正常深度思考的推理模型；连接真卡死无数据时在 `idleTimeoutMs` 内快速报错。
  3. **Web Streams 卡死即时中止（`sse.ts`）**：将 `AbortSignal` 显式绑定到 `reader.cancel()`，保证超时或用户按 Esc 时能立刻唤醒并释放阻塞中的 `reader.read()`。
- **真实公开 PR 端到端实测（`scripts/demo-review.ts` → `lorelum/lorelum#314`，`deepseek-v4.1-flash`，标准档）**：
  - 1 个变更文件（7,482 字符，1 组主题），心跳每 5 秒稳定记录思考帧（178.5s 时 4,053 帧），**183.7s 开始吐出公开正文，188.3s 完整结束并通过确定性硬校验**（证明拆分 `idleTimeoutMs` 与 `timeoutMs` 直接解决了此前 180s 误杀）；
  - 产出高质量四层同源报告：精准定位 `packages/backend/src/runtime/windows-process.ts:47-48`（新增 `SYNCHRONIZE` 权限掩码后 `OpenProcess` 返回 `NULL` 未区分 `ERROR_ACCESS_DENIED` 与进程已退出），并将依赖未展示调用方的 2 处边界疑问诚实归入「需要作者确认」，覆盖统计 `采集 1/1、经校验已审 1/1`。
- Node ESM 产物加载：`packages/core/dist/index.js` 正常导出 `buildReviewPlan`、`formatDeveloperReportMarkdown` 与 `callOpenAiModel`。
- `openspec validate public-pr-review-mvp --type change --strict`：通过（`11/22 tasks`）。

---

## 十、阶段 5 详细复盘：模块 4 — 本机 loopback 服务、状态机与独立诊断后端（2026-12-14）

### 这个模块落地的 5 块 Agent Runtime / Service 工程机制
前面阶段 2–4 造好了纯逻辑的核心引擎（`@judge/core`），模块 4 则是套在核心引擎外面的 **Agent Runtime Service（运行时调度与控制平面）**，核心解决「安全边界、单活流控、断点续跑、实时可观测与辅助故障隔离」：

1. **Trust Boundary & Credential Isolation（信任边界与凭据隔离）** — `server/http.ts`、`server/state.ts`
   - 仅绑定 `127.0.0.1` loopback，对全部 `/api/*` 校验 `Host / Origin / Sec-Fetch-Site`（防 DNS 重绑定和跨站请求），全部写操作及敏感读接口强制校验随机 `X-CSRF-Token`；
   - API Key 与 GitHub Token 仅存内存私有字段，任何对外状态快照、SSE 事件和磁盘日志均经白名单投影，绝不出现明文；切换接收方端点时自动清空旧密钥防跨接收方外泄。
2. **Single-Flight Control Loop & Recipient Cooldown Gate（单活控制环与接收方冷却门禁）** — `server/runner.ts`、`server/state.ts`
   - PR 审查、断点续跑、审后追问与一键体检共享同一把进程内互斥锁（Single-Flight），避免并发打爆上游限流额度；
   - 按规范化接收方维护 `cooldownByRecipient`，在入口与每次主题发请求前双重守住 `Retry-After` 冷却期，冷却期内返回 429 且发出 **0 次**上游请求。
3. **Session Checkpointing & Zero-Refetch Resume（会话检查点与零重拉续跑）** — `server/runner.ts`
   - 中断时在进程内存保留 `ResumeBundle`（固定 `PrSnapshot` + `ReviewPlan` + `ReviewCheckpoint` + `ModelRunIdentity` + `runId`）；点击「从中断处继续」时强校验模型、协议、思考模式、档位与 `runId` 一致，直接补跑剩余主题且 **0 次 GitHub 请求**；一旦切换模型或发新 PR，旧检查点与追问上下文立即失效。
4. **Coalesced Real-Time SSE Observability（带背压合并的实时 SSE 推送）** — `server/http.ts`、`server/runner.ts`
   - 推送心跳按阶段变化或 600ms 节流；`ReadableStream` 遵循 `desiredSize` 背压信号，遇到慢消费者只标 `dirty` 合并中间态并在 `pull()` 时补发最新快照，杜绝全量状态帧无界积压。
5. **Independent Diagnostics & Fault Isolation（独立三灯体检与辅助故障隔离）** — `server/diagnostics.ts`
   - 一键三灯体检严格沿用当前配置的模型、协议与思考模式，不发任何用户数据、不向界面裸贴样例代码；
   - 最近 20 条脱敏运行记录（`RunJournalStore`）任何磁盘读写异常均被安静捕获，标记 `journalUnavailable` 并退回内存列表，绝不阻断主审查。

### GPT（`gpt-6.3-astra` / `medium`）并发与安全复审采纳记录
本阶段独立只读复审共找出 **5 项真实安全/并发问题（2 高危 / 3 中危）**，全部核验成立并修复加测：
1. **F-01 高危（跨接收方密钥泄露）**：切换 `endpoint` 且未传新密钥时强制清空旧 `apiKey`，绝不把接收方 A 的密钥发给接收方 B。
2. **F-02 高危（体检与审查并发绕过 429 冷却）**：`POST /api/diagnostics/health` 接入共享 `beginOperation()` 互斥锁（运行中返回 409），同时在 `runThemesLoop` 每次发模型请求前增加一层 `cooldownGuardedFetch` 兜底检查。
3. **F-03 中危（运行中切模型后旧任务写回过期检查点）**：旧任务结束发布 `canResume` / `resumeBundle` / `followUpContext` 前复核当前 `modelIdentity` 是否仍一致，已切换则禁止写回。
4. **F-04 中危（旧标签页续跑误操作另一份 PR）**：`POST /api/review/resume` 支持并校验 `runId`，与当前中断任务不匹配时返回 `409 stale_run_id` 且 0 上游请求。
5. **F-05 中危（SSE 慢消费者无背压积压）**：`/api/events` 引入 `desiredSize <= 0` 的 `dirty` 合并 + `pull()` 补发最新快照策略，背压期间跳过保活帧。

### 阶段 5 产出文件
- [apps/workspace/src/server/state.ts](../apps/workspace/src/server/state.ts)：内存状态容器、白名单公开投影、接收方冷却表与密钥隔离。
- [apps/workspace/src/server/diagnostics.ts](../apps/workspace/src/server/diagnostics.ts)：三灯一键体检与最近 20 条脱敏运行记录（写盘异常隔离）。
- [apps/workspace/src/server/runner.ts](../apps/workspace/src/server/runner.ts)：用户输入意图解析、零拦截直审调度、节流心跳、0 GitHub 续跑与固定版本追问。
- [apps/workspace/src/server/http.ts](../apps/workspace/src/server/http.ts)：`127.0.0.1` loopback HTTP/SSE 服务、`Host/Origin/Sec-Fetch-Site/CSRF` 校验与静态资源托管。
- [apps/workspace/test/server.test.ts](../apps/workspace/test/server.test.ts)：端到端服务端集成测试（覆盖全部安全边界、429 冷却续跑、审后追问、三灯体检、不可写日志隔离及 F-01～F-05 回归）。

### 阶段 5 实测验证记录（2026-12-14，commit `853e4d7`）
- `bun run validate`：Biome 36 文件 0 错误 0 警告 → 包边界检查通过（2 包）→ 两包构建通过 → `tsc --noEmit` 0 错误 → `bun test` **32/32 通过**（214 断言，238ms）。
- Node ESM 产物加载：`apps/workspace/dist/index.js` 正常导出 `workspaceInfo` 与 `parseUserIntent`。
- `openspec validate public-pr-review-mvp --type change --strict`：通过（`15/22 tasks`）。

---

## 十一、阶段 6 详细复盘：模块 5 — 面向开发者的网页工作区（2026-12-14）

### 这个模块在 Agent 架构里管什么？
它对应 Agent 系统的 **Human-in-the-Loop 操作台（人机协同界面）**：把阶段 5 实时推送的画像、心跳、增量发现、四层同源报告、冷却倒计时和独立诊断抽屉，用最克制、清晰、无遮挡的方式交给人类开发者操作——**前端不藏任何业务猜测或模型密钥，纯消费服务端单一事实源**。

### 核心体验与布局落点（严格对应 `product-experience.md` 全部 5 份样板）
1. **单一主滚动视口（零双滚动条、零底部遮挡）** — `web/style.css`
   - 顶栏与底部输入区固定（`flex-shrink: 0`），中间 `.main-scroll` 占满 `flex: 1 1 auto; min-height: 0; overflow-y: auto` 成为唯一滚动容器；审查进入 `completed` / `partial` 时自动滚动定位到报告顶部。
2. **零门槛发起与随时熔断** — `web/Composer.tsx`、`web/App.tsx`
   - 未配置模型时顶栏醒目标识 + 引导横幅 + 禁用发送；配置后顶栏展示模型就绪态与 GitHub 匿名提示；
   - 粘贴公开 PR 链接立刻浮出轻量识别条 + 「标准审查（默认）」/「快速速览」切换，按回车或点发送立刻清空输入直接开审，绝不弹窗二次确认；运行中随时按 `Esc` 或点「停止」熔断。
3. **实时心跳进度卡 + 四层同源报告 + 单一故障卡** — `web/PrProgressCard.tsx`、`web/PrReportView.tsx`
   - 进度卡实时展示真实 PR 标题、短 SHA、文件分类计数、主题列表与真实连接心跳（`X 秒前收到响应`，绝不编造假百分比或 ETA），底层请求细节默认折在「运行详情」；
   - 四层报告直接渲染服务端结构化对象，「复制报告」直接复制服务端同源 `reportMarkdown`；原始代码引用与底部完整 40 位 SHA / 逐文件覆盖默认收起；
   - 故障卡展示 429 冷却倒计时与「从中断处继续」按钮，底层错误码和请求 ID 收在可复制的「技术详情」。
4. **独立设置弹窗与顶栏诊断抽屉** — `web/ModelSettings.tsx`、`web/DiagnosticsDrawer.tsx`
   - 模型设置支持端点、模型名、接口协议（`Chat Completions` / `Responses API`）、独立思考模式、可选推理强度、内存密钥与 GitHub 访问方式（匿名 / 本机 `gh` / 手动 Token）；
   - 诊断抽屉展示「连接与鉴权 / 流式传输 / 结构化输出」三盏灯（不裸贴样例代码），以及最近 20 条脱敏运行记录的一键展开复制和写盘不可用温和提示。

### 阶段 6 产出文件
- 构建与启动：[apps/workspace/vite.config.ts](../apps/workspace/vite.config.ts)、[apps/workspace/tsconfig.web.json](../apps/workspace/tsconfig.web.json)、[apps/workspace/src/cli.ts](../apps/workspace/src/cli.ts)（根命令 `bun run start`）。
- 前端应用：[apps/workspace/src/web/index.html](../apps/workspace/src/web/index.html)、[main.tsx](../apps/workspace/src/web/main.tsx)、[api.ts](../apps/workspace/src/web/api.ts)、[style.css](../apps/workspace/src/web/style.css)、[App.tsx](../apps/workspace/src/web/App.tsx)、[Composer.tsx](../apps/workspace/src/web/Composer.tsx)、[PrProgressCard.tsx](../apps/workspace/src/web/PrProgressCard.tsx)、[PrReportView.tsx](../apps/workspace/src/web/PrReportView.tsx)、[ModelSettings.tsx](../apps/workspace/src/web/ModelSettings.tsx)、[DiagnosticsDrawer.tsx](../apps/workspace/src/web/DiagnosticsDrawer.tsx)。

### 阶段 6 实测验证记录（2026-12-14，commit `0176167`）
- `bun run validate`：Biome 49 文件 0 错误 0 警告 → 包边界检查通过（2 包）→ `@judge/core` + `@judge/workspace`（含 Vite 生产打包 `dist/web/`，耗时 544ms）构建通过 → 后端与前端两套 `tsc --noEmit` 0 错误 → `bun test` **32/32 通过**（214 断言，232ms）。
- `openspec validate public-pr-review-mvp --type change --strict`：通过（`19/22 tasks`）。

---

## 十二、阶段 7.1 详细复盘：构建产物 + 真实浏览器 7 条核心路径验收（2026-12-14）

### 为什么规范要求必须跑真实浏览器，不能只看单测全绿？
这轮真浏览器验收直接给出了最硬的证据——**32 项单测全绿之后，真实浏览器依然当场抓出了 3 个真实生产缺陷 + 2 处真实布局瑕疵**：

1. **体检接口假忙碌缺陷（`server/http.ts`）**：`POST /api/diagnostics/health` 在 `finally { store.endOperation(); }` 执行前就调用了 `store.getPublicSnapshot()`，导致体检结束后返回 `busy: true`、顶栏一直卡在「审查中」 → 改为释放互斥锁后再生成响应快照并补回归断言。
2. **SSE 极速连推终态未刷出（`server/http.ts`）**：默认 `highWaterMark=1` 下，3ms 内连发多帧状态会触发 `desiredSize=0` 合并为 `dirty`，但 Bun HTTP 响应泵未再主动回调 `pull()` 刷出最终态 → 改为显式 `CountQueuingStrategy({ highWaterMark: 16 })` + `dirty` 50ms 合并复查定时器，兼顾有界防积压与 100% 终态实时送达。
3. **冷却倒计时首帧跳闪（`web/PrReportView.tsx`）**：跨 PR 复用组件时 `nowMs` 停留在上次挂载时间，刚命中 429 时按钮首帧闪现虚高秒数 → 在 `useEffect` 入口立刻 `setNowMs(Date.now())`。
4. **诊断抽屉卡片纵向压缩与按钮折行（`web/style.css`）**：`.drawer-scroll > *` 增加 `flex-shrink: 0`、`.btn` 增加 `white-space: nowrap; flex-shrink: 0`，修复第 3 盏灯被裁剪和「开始体检」折行。

### 修复后第二轮真实浏览器全量复验结果（7/7 全通过，零手动刷新，零控制台报错）
- **路径 1（冷启动引导 & 配置）**：未配置态顶栏提示 + 禁用发送；保存配置后立刻切为 `demo-flash · 就绪` + GitHub 匿名提示，DOM 零密钥泄露。
- **路径 2（小 PR 主链路 + 单一滚动区无遮挡 + 审后追问）**：贴链接即时识别 + 零确认直审；四层报告完整，原始依据与底部范围默认收起；`htmlHeight (800) <= viewportHeight (800)` 无双滚动条，滚到底部 `innerBottom (642.77) <= composerTop (678.83)` 零遮挡；审后追问基于当前固定报告作答。
- **路径 3 & 4（多主题心跳 + 429 冷却 + 0 GitHub 续跑）**：第 1 组阻塞卡片完整保留且无私有思考泄露；冷却结束点击「从中断处继续」补齐为「存在阻塞（2 项问题，`采集 2/2 · 已审 2/2`）」。
- **路径 5（SSE 中途断流）**：保留第 1 组卡片并标「部分完成」，故障卡明确提示流式中断并提供续跑。
- **路径 6（行号越界硬校验拒收）**：999 行幻觉被拒，问题数 0、`采集 1/1 · 已审 0/1`，折叠「技术详情」清晰展示 `invalid_evidence` 越界行区间。
- **路径 7（顶栏诊断抽屉 + 不可写日志隔离）**：三盏灯完整无裁剪全部通过、顶栏保持「就绪」；不可写日志目录显示温和提示且内存中完整展示 `#404/#303/#202/#101` 记录及「复制诊断」按钮。

### 当前状态与归档门禁
- `bun run validate` 32/32 通过（215 断言），`openspec validate public-pr-review-mvp --type change --strict` 通过（`20/22 tasks`）。
- 严格遵守《产品方案与规格编写通用准则》第五条：**尚未**将草稿规格合入 `openspec/specs/` 或对外文档，待你单独授权完成 **阶段 7.2（真实模型 + 真实公开 PR 浏览器验收）** 后再正式归档。

---

## 十三、阶段 7.2 详细复盘：真实模型 + 真实公开 PR 浏览器验收与系统性打磨（2026-12-19）

本阶段在真实本机环境（`http://127.0.0.1:4173`、真实 GitHub 公开 PR `#314` 与 `#272`、真实流式推理模型）连续暴露并彻底修复了 6 类只有真机实测才会触发的工程与体验问题：

1. **Context Compression（Diff-First 变更聚焦重构）** — `packages/core/src/review/{projection.ts,themes.ts}`、`source/classify.ts`
   - **根因**：此前对 ≤220 行修改文件直接灌入全文，且把数据库迁移快照（`migrations/**/meta/*.json`）与大段规划文档也塞进大 PR 主题，导致 `#272` 总投影达 45.4 万字符、单组达 5.4 万字符，推理模型思考极久。
   - **修复**：全部 `modified` 文件统一采用带 `±5` 行上下文的紧凑 diff hunk 投影，删除文件上限 40 行预览；机器快照与纯文档诚实归入 `uncovered` 不混入代码审查主题；单主题预算收紧至 24,000 字符、测试文件不再强塞核心代码主题。
   - **实测效果**：`#272` 总投影下降 41%（454K → 266K），核心主题降到 14K–23K；`#314` 端到端实测从 188 秒缩短至 **37 秒**（模型耗时 27.3 秒），`#272` 第 1 组 92.6 秒产出经行号硬校验的真实发现。
2. **非敏感偏好持久保留 + `.env` 启动自动就绪** — `apps/workspace/src/{cli.ts,server/diagnostics.ts,server/http.ts}`
   - **修复**：将端点、模型名、协议、思考模式、推理强度及 `gh-cli` 选项按白名单落盘到 `~/.lorelum-judge/workspace-prefs.json`（`0600`），同时启动时显式读取项目根目录 `.env` 自动载入进程内存 API Key（绝不把任何密钥写进偏好文件或前端状态）。
3. **只读 GitHub GET 瞬时网络抖动有限重试 + 故障卡一键重试** — `packages/core/src/source/github.ts`、`apps/workspace/src/web/{PrReportView.tsx,PrProgressCard.tsx,App.tsx}`
   - **修复**：blob 下载并发由 6 降为 4，仅在未收到任何 HTTP 响应的瞬时网络异常时重试最多 2 次（300ms / 900ms，严禁重试 403/404/429）；不可续跑的取材失败卡增加「重新审查该 PR」一键按钮，进度卡 PR 编号改为真实外链。
4. **Bun SSE 120 秒断推 + 停止竞态修复** — `apps/workspace/src/server/{http.ts,state.ts}`
   - **根因**：`Bun.serve({ idleTimeout: 120 })` 在第 120 秒切断 `/api/events` 长连接，同时 `POST /api/review/stop` 未等待取消收尾就返回了旧的 `busy: true` 状态。
   - **修复**：对 `/api/events` 调用 `srv.timeout(req, 0)` 解除长连接超时切断；`WorkspaceStateStore.waitUntilIdle(1500)` 让 `/api/review/stop` 等待中止收尾后直接返回最终 `busy: false` 状态。
5. **本机固定随机 CSRF 令牌 + `index.html` 禁缓存 + 前端三道自愈** — `apps/workspace/src/{cli.ts,server/diagnostics.ts,server/http.ts,web/api.ts,web/App.tsx}`
   - **根因**：重启服务端会轮换内存 CSRF 令牌，而无 `no-store` 的 `index.html` 缓存与错误码拼写偏差导致页面偶发报 `缺少或无效的 X-CSRF-Token`。
   - **修复**：本地 CLI 在 `~/.lorelum-judge/workspace-csrf.token`（`0600`）持久化本机随机 CSRF 令牌（单测仍保持隔离随机）；`index.html` 返回 `Cache-Control: no-store`；前端在空令牌预取、`pageshow`/SSE 重连刷新及 `403 invalid_csrf` 时自动刷新重试。
6. **无外部依赖安全 Markdown 渲染与两行运行记录卡片** — `apps/workspace/src/web/{MarkdownText.tsx,PrReportView.tsx,DiagnosticsDrawer.tsx,App.tsx,style.css}`
   - **修复**：审后追问与报告卡片内联代码/加粗改用纯 React 元素安全渲染（无 `dangerouslySetInnerHTML`），追问新增自动滚入视口，最近运行记录拆为「标题 / 时间与模型名」两行清晰卡片。

### 阶段 7.2 真实环境验收证据（2026-12-19）
- **自动化验证**：`bun run validate` 全绿（Biome 50 文件 0 错 0 警、包边界检查通过、前后端构建与双 `tsc --noEmit` 0 错、`bun test` **35/35 通过**，236 项断言）。
- **真实浏览器全链路验证**：
  - 一键模型体检：连接与鉴权 / 流式传输 / 结构化输出三灯全绿（3.0–3.6 秒）；
  - 中小公开 PR `#314`（标准档）：总耗时 **37 秒**（模型 27.3 秒），产出「建议修改」报告与经行号硬校验的问题卡片（`windows-process.ts:42-52`）及作者确认项，审后追问 20 秒内作答，诊断抽屉正确落入最近运行记录；
  - 大型公开 PR `#272`（标准档，62 个文件）：约 **20 秒**完成 62 文件固定版本采集（0 次 `network_error`），零模型拆成 15 组主题，第 1 组 92.6 秒完成并实时增量呈现问题卡片（`semantic-index-routing.ts:13 · semantic.ts:127-139`），中途停止完整保留第 1 组发现并展示「部分完成」与「从中断处继续」；
  - 用户本机实测验收确认链路合格，准予进入阶段 7.3 正式归档。

---

## 十四、换新对话如何无缝续接

如果以后新开一个对话继续开发本项目，只需告诉接手 Agent：
> “请先阅读 `E:\lorelum-judge-v2\AGENTS.md`、`E:\lorelum-judge-v2\docs\build-journal.md` 以及 `E:\lorelum-judge-v2\openspec\specs\public-pr-review\spec.md`，当前 MVP（阶段 0–7）已完整验收并归档在 `main`，接下来按新需求开启下一阶段 OpenSpec 变更。”
