# Lorelum Judge

Lorelum Judge 是一个面向开发者的本地公开 GitHub PR 静态代码审查工作区与核心评测引擎。

它采用**代码主导编排、模型负责深度推理、确定性硬校验守底线**的设计：不把整份大 PR 一次性灌给模型，也不依赖脆弱的“准备模型”；而是先零模型锁定固定版本并按模块与依赖聚合成有界 diff 审查主题，再通过流式心跳逐组审查、做路径与行号硬校验，最终输出页面与纯文本完全同源的四层开发者报告。

## 核心能力与边界

### 当前提供
- **零门槛发起公开 PR 审查**：支持粘贴公开 GitHub PR 链接（裸链接或附带重点排查方向），发送即启动审查，不弹窗做二次确认。
- **固定版本取材与 Diff-First 上下文压缩**：锁定 PR 的 `base / merge-base / head` 固定版本并校验 Git blob SHA-1 与版本漂移；修改文件默认采用带 `±5` 行上下文的紧凑 diff 投影，自动诚实跳过机器生成快照与纯规划文档（显式记入未覆盖清单，不虚报全覆盖）。
- **语义主题分治与实时心跳**：零模型按目录模块与静态相对导入聚类分组，逐组流式审查并展示真实连接阶段（连接中 / 思考中 / 生成中）与响应时间，支持随时按 `Esc` 停止。
- **确定性证据硬校验与四层同源报告**：模型输出的每条发现都必须命中已送入的文件路径与可见行区间，越界或非法输出直接拒收且不计入已审覆盖；页面视图与「复制报告」基于同一份已校验结构生成。
- **中途失败保留现场与断点续跑**：遇到 HTTP 429 限流、流式中断、校验失败或手动停止时，完整保留已完成主题的发现并标为「部分完成」；遵守 `Retry-After` 冷却且绝不自动重试 429，支持「从中断处继续」只补跑剩余主题（0 次 GitHub 重拉）。
- **审后固定版本追问与独立诊断**：审完可直接在输入框针对当前固定版本报告追问；顶栏「诊断」抽屉提供一键三灯模型体检（连接与鉴权 / 流式传输 / 结构化输出）与最近 20 条脱敏运行记录。
- **本地信任边界**：仅监听 `127.0.0.1` loopback，校验 `Host / Origin / Sec-Fetch-Site / X-CSRF-Token`；API Key 与手动 GitHub Token 仅驻留进程内存，绝不落盘或暴露到前端与诊断记录。

### 明确边界（不自动执行）
- 仅做公开 GitHub PR 静态源码审查，**不运行**候选代码或自动化测试（测试源码不等于测试通过）。
- 审查结论**不授予**修改文件、提交、推送、合并、发布或自动回写 GitHub 评论的权限。

## 快速开始

### 前置条件
- [Bun](https://bun.sh/) `1.4+`
- Node.js `22+`
- 一个可用的 OpenAI-compatible 模型端点与 API Key（支持 `Chat Completions` 与 `Responses API`）
- 可选：已登录的 [GitHub CLI (`gh`)](https://cli.github.com/) 或只读 GitHub Token（未配置时自动以匿名方式访问公开 PR，受 GitHub 每小时 60 次配额限制）

### 安装与启动

```sh
bun install
```

可选：在项目根目录复制 `.env.example` 为 `.env` 并填入模型配置（`.env` 已在 `.gitignore` 中排除；启动时仅显式读取 `.env` 将 API Key 载入进程内存，也可留空后直接在页面右上角「模型设置」填写）：

```sh
cp .env.example .env
bun run start
```

启动后浏览器访问 `http://127.0.0.1:4173`（如需自定义端口可运行 `bun run apps/workspace/src/cli.ts --port 4200`）。

非敏感界面偏好（端点、模型名、协议、思考模式、`gh-cli` 开关）会自动保存在 `~/.lorelum-judge/workspace-prefs.json`；API Key 与手动 GitHub Token 仅存于进程内存。

## 仓库结构

两包单向依赖架构（`@judge/workspace -> @judge/core`，由 `scripts/check-boundaries.ts` 强制门禁）：

```text
packages/core/          纯 TypeScript 审查引擎（零 Web/UI 依赖）
  src/source/           固定版本 GitHub 取材、SHA-1 与版本漂移校验、零模型分类
  src/model/            双协议流式传输（Chat Completions / Responses）、SSE 解码与脱敏心跳
  src/review/           Diff-First 投影、语义主题聚类、Prompt 构造、硬校验、四层报告与续跑
apps/workspace/         本机工作区服务端与开发者前端
  src/cli.ts            本地启动入口（.env 内存预载、偏好与本机 CSRF 令牌）
  src/server/           127.0.0.1 loopback HTTP/SSE 服务、单活调度、429 冷却门禁与诊断存储
  src/web/              React + Vite 单一主滚动区开发者工作区 UI
openspec/specs/         已归档的正式能力验收规格（OpenSpec）
docs/build-journal.md   分阶段架构设计、Agent 概念对照与全链路排障手册
```

## 开发与验证

```sh
# 格式化与全量门禁（Biome + 包边界 + 前后端构建 + 双 TypeScript 检查 + 全量单测与集成测试）
bun run format
bun run validate

# 校验已归档 OpenSpec 规格
openspec validate --specs --strict
```

## 相关文档
- 正式验收规格：[openspec/specs/public-pr-review/spec.md](openspec/specs/public-pr-review/spec.md)
- 构建日志、Agent 架构与排障速查表：[docs/build-journal.md](docs/build-journal.md)
- 仓库工程规范：[AGENTS.md](AGENTS.md)
