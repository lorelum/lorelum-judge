# Lorelum Judge v2 项目工程准则

本仓库从零构建，目标是让每个模块清晰透明、没有黑盒、可直接维护和验证。

## 1. 包所有权与单向依赖

```text
apps/workspace (@judge/workspace)  --->  packages/core (@judge/core)
```

- `packages/core`：纯核心业务（PR 取材、模型通道、主题审查引擎与四层报告归并），不碰 HTTP、浏览器或本机界面。
- `apps/workspace`：本机 loopback 服务与前端工作区，只通过 `@judge/core` 公开入口调用核心能力。
- 禁止跨包相对路径引用（`../` 越出包目录），禁止反向依赖；由 `bun run check:boundaries` 强制把关。
- 没有真实消费者时，不提前创建空包或空抽象层。

## 2. 先立规范，再写代码

凡是用户能感知到变化的功能或行为改动，必须先在 `openspec/changes/<change-name>/` 写齐并对齐：
1. `product-experience.md`（写给人看的体验说明 + 真实样板）
2. `specs/<capability>/spec.md`（只定外部可观察行为的正式验收规矩，过 `openspec validate --strict`）
3. `design.md` 与 `tasks.md`（开发方案与任务拆解）

草稿期不提前写入 `openspec/specs/` 或对外用户文档；真实环境验收通过后再归档。

## 3. 绝不妥协的四条底线

- **证据真实**：缺失证据绝不伪造缺陷或分数；失败/未开始主题绝不计入已审覆盖；静态审查不冒充测试通过。
- **限流克制**：遇到 HTTP 429 或上游限流，绝不自动重试；遵守上游 `Retry-After` 冷却期。
- **安全与隐私**：API 密钥和 GitHub Token 仅存进程内存，绝不写入日志、状态快照或磁盘；未经明确授权不外发数据；审查结论不自动授予写代码、commit、push 或合并权限。
- **辅助不拖垮主流程**：本机诊断记录写盘失败等辅助异常必须安静隔离，绝不阻断主审查。

## 4. 统一验证入口

提交前必须全部通过：

```sh
bun run validate
```

包含：格式与 lint（Biome）→ 包依赖边界检查 → 全仓 TypeScript 严格类型检查 → 全仓测试 → 全仓构建。
