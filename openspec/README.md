# OpenSpec 规范目录说明

本目录严格遵循《产品方案与规格编写通用准则》，管理所有影响用户体验或外部契约的变更。

## 目录分工

- `openspec/changes/<change-name>/` — **进行中的变更草稿**（讨论、设计与开发阶段全部留在这里）：
  - `product-experience.md`：产品体验说明（写给人看：连贯主路径、真实界面样板、不同用户情形、真实故障收场、默认值与授权范围、不变项与不做项、真实环境验收路径）。
  - `specs/<capability>/spec.md`：正式验收规矩（写给开发和测试看：只定外部可观察行为，零内部实现，区分现状与新增，每条 `SHALL`/`MUST` 配具体 `WHEN / THEN` 场景）。
  - `proposal.md`：变更背景、能力摘要与影响范围。
  - `design.md`：技术设计与模块边界（写给开发看）。
  - `tasks.md`：按顺序拆解的实施与验收清单。
- `openspec/specs/` — **正式规格库**（只收录已在真实环境验收通过的稳定能力）。

## 校验与归档时机

- 变更草稿写完或修改后，必须通过严格校验：
  ```sh
  openspec validate <change-name> --type change --strict
  ```
- 草稿期绝不提前修改 `openspec/specs/` 或对外用户文档；只有真实环境验收全部通过后，再将变更同步合入 `openspec/specs/` 并补齐对外使用指南。
