# 实施与验收任务拆解

本清单与 [product-experience.md](./product-experience.md)、[specs/public-pr-review/spec.md](./specs/public-pr-review/spec.md) 及 [design.md](./design.md) 严格同步。每完成一个阶段同步勾选并更新 `docs/build-journal.md`；草稿期不修改 `openspec/specs/` 或对外用户文档。

## 阶段 2：模块 1 — PR 取材与零模型画像（`packages/core/src/source/`）

- [x] 2.1 在 `packages/core/src/types.ts` 定义清晰的 PR 快照、文件分类、主题计划、主题结果与四层报告纯类型结构。
- [x] 2.2 实现 `source/github.ts`：解析公开 GitHub PR URL、校验仓库公开可见、固定读取 `base / head / merge-base` 树与双侧 blob（含 Git SHA-1 校验与读取后版本漂移核验），区分 404 与配额耗尽错误。
- [x] 2.3 实现 `source/classify.ts`：零模型文件分类（`core / test / docs_config`）、模块归组键提取与静态相对导入扫描。
- [x] 2.4 编写离线单测 + 一个可直接运行的终端演示脚本，打印真实 PR 标题、短 SHA、文件分类统计与模块列表，通过 `bun run validate`。

## 阶段 3：模块 2 — 模型通道与真实流式心跳（`packages/core/src/model/`）

- [x] 3.1 实现 `model/sse.ts`：解码标准 SSE 事件、保活注释帧、分片 UTF-8、上游错误事件与 `[DONE]` 终止符，流中途断开返回明确断流原因。
- [x] 3.2 实现 `model/client.ts`：OpenAI-compatible 流式/JSON 请求器，支持独立思考模式参数、只读脱敏心跳回调（字节数 / SSE 事件数 / 公开文本字数）、HTTP 429 `Retry-After` 提取与零自动重试，不泄露思考原文或密钥。
- [x] 3.3 编写离线流式/429/断流/不泄露思考原文单测 + 一个终端直连模型体检脚本，通过 `bun run validate`。

## 阶段 4：模块 3 — 语义主题审查引擎与四层同源报告（`packages/core/src/review/`）

- [x] 4.1 实现 `review/themes.ts`：基于模块与静态导入关系的确定性主题聚类与字符预算切分，支持 `standard` 与 `fast` 两档（脱离模型名），超限或快速档跳过文件显式记入 `uncovered`。
- [x] 4.2 实现 `review/prompt.ts` 与 `review/verify.ts`：构造直白可读的审查 Prompt（保留用户显式 `focus`）与确定性硬校验（验证单 JSON、文件路径与行号在可见范围内，防止幻觉条目进入报告）。
- [x] 4.3 实现 `review/execute.ts` 与 `review/report.ts`：跳过准备模型的单主题有界执行、失败/限流隔离（0 覆盖）、跨主题去重归并、诚实覆盖统计（已采集 vs 已审）、四层同源开发者报告（结构化对象 + 纯文本复制）及固定版本追问上下文生成。
- [x] 4.4 编写全链路确定性单测（含大小 PR 分组、429 部分完成、行号越界拒收、无缺陷报告、复制同源），并视需要做一次独立后端架构复审，通过 `bun run validate`。

## 阶段 5：模块 4 — 本机服务与诊断后端（`apps/workspace/src/server/`）

- [x] 5.1 实现 `server/state.ts` 与 `server/http.ts`：仅监听 `127.0.0.1` 的 Bun 服务，校验 `Host / Origin / Sec-Fetch-Site / X-CSRF-Token`，内存保存模型配置（含独立思考模式）与凭据，提供状态快照与 SSE 实时事件流。
- [x] 5.2 实现 `server/runner.ts`：零拦截公开 PR 直审调度、节流心跳推送、每组通过校验后增量更新报告、按接收方强制执行 429 `Retry-After` 冷却门禁、「从中断处继续」复用固定快照不重拉 GitHub，以及审后固定版本报告上下文追问。
- [x] 5.3 实现 `server/diagnostics.ts`：三灯一键模型体检（严格沿用当前模型与思考模式，不发送用户数据）、最近 20 条脱敏运行记录读写（`GET /api/runs`）与磁盘写失败安静隔离。
- [x] 5.4 编写服务端集成测试（含 CSRF、429 冷却拒发、续跑 0 GitHub 调用、审后追问、三灯体检、写盘失败隔离）并做并发/安全边界复审，通过 `bun run validate`。

## 阶段 6：模块 5 — 面向开发者的前端工作区（`apps/workspace/src/web/`）

- [x] 6.1 接入 React + Vite 构建到 `apps/workspace`，保持根 `bun run validate` 一键通过。
- [x] 6.2 实现顶栏就绪态、未配置模型引导、GitHub 匿名提示、输入框 PR 轻量识别条与「标准审查（默认）」/「快速速览」切换，以及「模型设置」（含独立思考模式）。
- [x] 6.3 实现实时进度卡（真实标题、短版本、分类、主题列表、真实连接心跳、停止 Esc、折叠运行详情）、四层开发者报告（单一主滚动区无双滚动条无底部遮挡、审完自动定位、同源复制、原始依据与底部范围默认收起）及清爽故障卡（429 冷却倒计时 + 「从中断处继续」 + 折叠可复制技术详情）。
- [x] 6.4 实现顶栏「诊断」抽屉（三灯一键体检不裸贴样例代码 + 最近 20 条运行记录一键展开复制 + 写盘不可用温和提示）。

## 阶段 7：两阶段真实环境验收与正式归档

- [x] 7.1 第一阶段真实浏览器验收（对接本地可控服务端）：完整跑通并核对 7 条核心路径（未配置引导、小 PR 主链路与追问、多主题大 PR 增量呈现与无遮挡布局、429 保留现场+冷却+续跑、SSE 心跳与断流、回复校验失败隔离、顶栏诊断抽屉三灯体检与写盘失败隔离）。
- [x] 7.2 第二阶段真实环境验收（须获用户单独授权）：使用实际配置模型与接收方在真实浏览器中对真实公开 PR 从贴链接直接发送走完全程，如实记录耗时、覆盖与异常。
- [ ] 7.3 全部验收通过后，按规范第五条将本次能力合入 `openspec/specs/` 并补齐对外用户文档。
