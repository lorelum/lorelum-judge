import { CORE_VERSION } from "@judge/core";

/**
 * @judge/workspace 公开入口。
 * 当前为阶段 0 基础设施骨架，验证 apps/workspace -> packages/core 单向引用已打通。
 */
export function workspaceInfo(): { readonly app: string; readonly coreVersion: string } {
  return {
    app: "@judge/workspace",
    coreVersion: CORE_VERSION,
  };
}
