import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  formLines,
  type InventoryPath,
  togglePath,
  WorkspaceInventory,
} from "../src/workspace-inventory.js";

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
      readPaths: "edited.ts",
      writePaths: "",
      setReadPaths: () => {},
      setWritePaths: () => {},
    }),
  );
  const text = html.replace(/<[^>]*>/g, "").replaceAll("&quot;", '"');
  expect(text).toContain('"tracked.ts"状态：已纳入 · 来源：已提交');
  expect(text).toContain('"edited.ts"状态：已纳入 · 来源：已修改');
  expect(text).toContain('"new.ts"状态：已纳入 · 来源：未跟踪');
  expect(text).toContain('".env"状态：已排除 · 来源：未跟踪 · 排除原因：本地密钥');
  expect(text).toContain('"old.ts"状态：已删除 · 来源：已修改');
  for (const label of ["读取", "写入"]) {
    for (const path of ["tracked.ts", "edited.ts", "new.ts"])
      expect(html).toContain(`aria-label="${label} &quot;${path}&quot;"`);
    for (const path of [".env", "old.ts"])
      expect(html).not.toContain(`aria-label="${label} &quot;${path}&quot;"`);
  }
});

test("checkboxes and manual entries round-trip whitespace without granting a sibling", () => {
  const candidates: InventoryPath[] = ["note", "note ", " note", " "].map((path) => ({
    path,
    origin: "untracked",
    status: "present",
    exclusionReason: null,
  }));
  const read = " note\n\n \nnote ";
  const write = "note";
  const change = (value: string, path: string, checked: boolean) =>
    togglePath(new Set(formLines(value)), path, checked);
  const checkedLabels = (readPaths: string, writePaths: string) =>
    renderToStaticMarkup(
      createElement(WorkspaceInventory, {
        candidates,
        readPaths,
        writePaths,
        setReadPaths: () => {},
        setWritePaths: () => {},
      }),
    )
      .match(/<input\b[^>]*>/g)
      ?.filter((input) => input.includes('checked=""'))
      .map((input) => /aria-label="([^"]+)"/.exec(input)?.[1]?.replaceAll("&quot;", '"'));
  expect(checkedLabels(read, write)).toEqual([
    '写入 "note"',
    '读取 "note "',
    '读取 " note"',
    '读取 " "',
  ]);
  const readBoth = change(read, "note", true);
  const writeBoth = change(write, "note ", true);
  expect(formLines(readBoth)).toEqual([" note", " ", "note ", "note"]);
  expect(formLines(writeBoth)).toEqual(["note", "note "]);
  expect(checkedLabels(change(readBoth, "note ", false), change(writeBoth, "note", false))).toEqual(
    ['读取 "note"', '写入 "note "', '读取 " note"', '读取 " "'],
  );
});
