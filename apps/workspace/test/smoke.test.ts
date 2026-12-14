import { expect, test } from "bun:test";
import { workspaceInfo } from "../src/index.js";

test("@judge/workspace 正确通过公开入口消费 @judge/core", () => {
  expect(workspaceInfo()).toEqual({
    app: "@judge/workspace",
    coreVersion: "0.1.0",
  });
});
