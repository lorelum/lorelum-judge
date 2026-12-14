import { CORE_VERSION } from "@judge/core";

export * from "./server/diagnostics.js";
export * from "./server/http.js";
export * from "./server/runner.js";
export * from "./server/state.js";

export function workspaceInfo(): { readonly app: string; readonly coreVersion: string } {
  return {
    app: "@judge/workspace",
    coreVersion: CORE_VERSION,
  };
}
