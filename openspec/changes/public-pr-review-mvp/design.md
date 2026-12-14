# 技术设计与模块开发方案

本文面向开发者，说明如何在两包 Monorepo（`@judge/workspace -> @judge/core`）中用最直接、透明、无黑盒的方式实现 [product-experience.md](./product-experience.md) 与 [specs/public-pr-review/spec.md](./specs/public-pr-review/spec.md) 的全部承诺。

---

## 1. 模块全景与文件规划（零黑盒、高可读）

整个 MVP 只分成 **5 个清晰模块**，每个模块控制在 2–4 个小文件以内：

```text
packages/core/src/
├── types.ts                  # 全核心共享纯数据结构（PR 快照、主题计划、审查结果、四层报告）
├── source/                   # 【阶段 2 / 模块 1】PR 取材与零模型画像
│   ├── github.ts             # 解析 PR URL、拉取固定 base/head/merge-base、树与双侧 blob（校验 git blob SHA-1 与版本一致性）
│   └── classify.ts           # 零模型文件分类（core / test / docs_config）、模块归组键与静态相对导入扫描
├── model/                    # 【阶段 3 / 模块 2】OpenAI-compatible 流式模型通道
│   ├── sse.ts                # 极简 SSE 帧解码器（处理注释保活帧、UTF-8 分片、错误事件与 [DONE]）
│   └── client.ts             # 流式/JSON 请求器：只读脱敏心跳回调、HTTP 429 Retry-After 提取、绝不自动重试、绝不泄露思考原文与密钥
├── review/                   # 【阶段 4 / 模块 3】语义主题审查引擎与四层同源报告
│   ├── themes.ts             # 按模块+导入关系聚合主题、字符预算切分（standard / fast 两档）、明示未覆盖清单
│   ├── prompt.ts             # 直白可读的审查 Prompt 模板（显式保留用户 focus，约束严格 JSON 输出）
│   ├── verify.ts             # 确定性硬校验：解析单 JSON、核对文件路径与行号在可见范围内、隔离坏条目
│   ├── execute.ts            # 单主题有界执行（跳过准备模型）与跨主题断点续跑辅助
│   └── report.ts             # 跨主题去重归并、诚实覆盖统计（已采集 vs 已审）、四层同源报告与追问上下文生成
└── index.ts                  # @judge/core 唯一公开出口

apps/workspace/src/
├── server/                   # 【阶段 5 / 模块 4】本机 loopback 服务与调度后端
│   ├── state.ts              # 内存会话状态（配置与密钥仅存内存）、429 接收方冷却表、固定快照续跑表
│   ├── runner.ts             # 零拦截 PR 审查调度、节流心跳推送、每组完成增量更新报告、「从中断处继续」与追问上下文
│   ├── diagnostics.ts        # 三灯一键模型体检（严格按当前配置与思考模式）+ 最近 20 条脱敏记录落盘与故障隔离
│   └── http.ts               # Bun.serve loopback（127.0.0.1）+ Host/Origin/CSRF 校验 + REST & SSE 路由
└── web/                      # 【阶段 6 / 模块 5】面向开发者的 React 前端
    ├── api.ts                # HTTP + SSE 客户端连接与自动状态同步
    ├── App.tsx               # 顶栏（模型就绪态 / GitHub 匿名提示 / 模型设置 / 诊断）+ 单一滚动区主布局
    ├── Composer.tsx          # 输入框、粘贴 PR 轻量识别条、标准/快速档切换与模型/接收方明示
    ├── PrProgressCard.tsx    # 真实标题、短 SHA、文件分类、主题列表、实时连接心跳、停止(Esc) 与折叠运行详情
    ├── PrReportView.tsx      # 四层开发者报告（同源复制）、审完自动定位、清爽故障卡（429 冷却倒计时 + 续跑 + 技术详情）
    ├── ModelSettings.tsx     # 模型 URL / 模型名 / 内存密钥 / 独立思考模式设置
    ├── DiagnosticsDrawer.tsx # 顶栏「诊断」抽屉（三灯体检 + 最近 20 条运行记录展开与复制）
    └── style.css             # 单一主滚动容器排版（零双滚动条、零底部遮挡）
```

---

## 2. 关键架构取舍与核心不变量

### 2.1 固定证据与版本一致性（模块 1）
- 拉取公开 PR 元数据时先校验基础仓库与来源仓库均非私有，锁定 `baseSha`、`headSha` 和 `mergeBaseSha`。
- 通过固定提交 SHA 读取文件树与双侧 blob，并对每个 blob 校验 Git SHA-1 完整性；读取完所有文件后复核一次 PR `headSha`，若期间发生新提交，立即中止并报告版本漂移（`oldHead -> newHead`）。
- 零模型分类与静态导入解析完全确定性、无网络/无模型依赖，3–5 秒内即可给出 PR 标题、分类统计和主题计划。

### 2.2 流式心跳与限流克制（模块 2）
- 仅向调用方暴露只读计数器回调：`{ kind: "chunk" | "sse_event" | "public_text", bytesReceived, sseEventCount, publicTextChars }`。即使推理模型在吐首字前连续思考数十秒，只要上游发保活注释或思考帧，心跳即可真实刷新“思考中 · X 秒前收到响应”。
- 遇到 HTTP 429 或响应体 `rate_limit_error`，提取安全的 `retryAfterSeconds`、脱敏错误码与 `requestId`，立刻抛出结构化错误；客户端内部**零自动重试**。
- 原始思考字段（如 `reasoning_content`）和 API 密钥在传输层直接丢弃/隔离，永不进入返回值或日志。

### 2.3 主题聚合、确定性硬校验与诚实覆盖（模块 3）
- **语义主题聚合**：优先用并查集按「同模块目录 + 同包内相对导入」聚合核心代码，再按实际编译消息字符预算装包（小 PR 自动保持 1 组；大 PR 聚成少量内聚主题）。`standard` 覆盖全部核心及关联测试/配置，`fast` 仅审核心并在 `uncovered` 中明示跳过的测试与文档；两档均与模型名、思考模式完全解耦。
- **硬校验防幻觉**：要求模型输出单个 JSON 对象，逐条校验：① JSON 结构合法；② 每条问题引用的 `path` 确实在本主题可见清单中；③ `startLine..endLine` 位于该文件实际可见行范围内；④ 必填字段（`severity / title / condition / impact / direction / attribution`）非空。任一主题若解析失败或整份非法，标记该主题 `failed`、**不计入 `reviewedPaths`**，绝不污染已完成主题的报告。
- **单一事实源**：`buildDeveloperReport()` 汇总所有 `completed` 主题的已校验问题并按严重度排序、去重，同时产出结构化四层模型；`formatDeveloperReportMarkdown()` 直接把同一对象序列化为纯文本，确保页面与「复制报告」100% 一致。

### 2.4 本机服务安全、续跑与辅助隔离（模块 4）
- 仅监听 `127.0.0.1`，校验 `Host`、`Origin`、`Sec-Fetch-Site` 和随机生成的 `X-CSRF-Token`。
- API 密钥与 GitHub Token 仅驻留进程内存，所有发往前端的状态快照与写入磁盘的诊断记录均经过白名单投影与敏感串拦截。
- **429 冷却门禁与续跑**：服务端维护 `cooldownByRecipient` 映射；「从中断处继续」校验当前模型、接收方、思考模式、审查档位与快照身份一致且不在冷却期内，然后直接复用内存固定快照仅调度未完成主题，**GitHub 请求数增加为 0**。
- **写盘故障隔离**：最近 20 条运行记录优先写入本机私有目录，写入异常时捕获并标记 `journalUnavailable = true`，同时保留内存列表供当前会话查看，绝不中断主审查。

### 2.5 单一滚动视口与零遮挡排版（模块 5）
- 主区域采用 `flex-direction: column; height: 100%; overflow: hidden`；对话/报告流占据 `flex: 1 1 auto; min-height: 0; overflow-y: auto` 成为**唯一主滚动区**；输入区固定在滚动区下方（`flex-shrink: 0`），彻底杜绝嵌套双滚动条和底部遮挡。

---

## 3. 复杂后端架构的双视角评审节点

在进入以下两个高复杂度后端模块实现前/后，按需调用外部模型（GPT）做只读架构与边界评审，再由主开发筛选采纳：
1. **阶段 4（模块 3：审查引擎）**：复核主题聚类边界、跨主题去重与确定性行号校验是否漏掉边界情况；
2. **阶段 5（模块 4：本机服务）**：复核 SSE 并发状态机、取消与续跑竞态、CSRF 与凭据脱敏边界。
