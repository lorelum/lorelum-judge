import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type InventoryPath, WorkspaceInventory } from "../src/workspace-inventory.js";

test("permission review shows the entire discovered inventory but grants controls only for present files", () => {
  const candidates: InventoryPath[] = [
    { path: "tracked.ts", origin: "committed", status: "present", exclusionReason: null },
    { path: "edited.ts", origin: "modified", status: "present", exclusionReason: null },
    { path: "new.ts", origin: "untracked", status: "present", exclusionReason: null },
    { path: ".env", origin: "untracked", status: "excluded", exclusionReason: "本地密钥" },
    { path: "old.ts", origin: "modified", status: "deleted", exclusionReason: null },
  ];
  const html = renderToStaticMarkup(
    createElement(WorkspaceInventory, {
      candidates,
      readPaths: ["edited.ts"],
      writePaths: [],
      setReadPaths: () => {},
      setWritePaths: () => {},
    }),
  );
  const text = html.replace(/<[^>]*>/g, "");
  expect(text).toContain("tracked.ts状态：已纳入 · 来源：已提交");
  expect(text).toContain("edited.ts状态：已纳入 · 来源：已修改");
  expect(text).toContain("new.ts状态：已纳入 · 来源：未跟踪");
  expect(text).toContain(".env状态：已排除 · 来源：未跟踪 · 排除原因：本地密钥");
  expect(text).toContain("old.ts状态：已删除 · 来源：已修改");
  for (const label of ["读取", "写入"]) {
    for (const path of ["tracked.ts", "edited.ts", "new.ts"])
      expect(html).toContain(`aria-label="${label} ${path}"`);
    for (const path of [".env", "old.ts"])
      expect(html).not.toContain(`aria-label="${label} ${path}"`);
  }
});
