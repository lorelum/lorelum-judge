import type { WorkspaceCandidate } from "@lorelum/judge-workflow";

export type InventoryPath = Pick<
  WorkspaceCandidate,
  "path" | "origin" | "status" | "exclusionReason"
>;
const origins = { committed: "已提交", modified: "已修改", untracked: "未跟踪" };
const statuses = { present: "已纳入", deleted: "已删除", excluded: "已排除" };

// CR/LF filenames are rejected during discovery. Empty lines select nothing;
// every other character (including a line consisting entirely of spaces) is data.
export function formLines(value: string): string[] {
  return value.split("\n").filter(Boolean);
}

export function togglePath(selected: ReadonlySet<string>, path: string, checked: boolean): string {
  const paths = new Set(selected);
  if (checked) paths.add(path);
  else paths.delete(path);
  return [...paths].join("\n");
}

export function WorkspaceInventory({
  candidates,
  readPaths,
  writePaths,
  setReadPaths,
  setWritePaths,
}: {
  candidates: readonly InventoryPath[];
  readPaths: string;
  writePaths: string;
  setReadPaths: (paths: string) => void;
  setWritePaths: (paths: string) => void;
}) {
  const controls = [
    ["读取", new Set(formLines(readPaths)), setReadPaths],
    ["写入", new Set(formLines(writePaths)), setWritePaths],
  ] as const;
  return (
    <div className="path-list">
      {candidates.map(({ path, status, origin, exclusionReason }) => (
        <div className="permission-path" key={path}>
          <span>
            <code className="path-literal">{JSON.stringify(path)}</code>
            <br />
            <small className="muted">
              状态：{statuses[status]} · 来源：{origins[origin]}
              {exclusionReason && ` · 排除原因：${exclusionReason}`}
            </small>
          </span>
          {status === "present" &&
            controls.map(([label, selected, update]) => (
              <label className="check" key={label}>
                <input
                  type="checkbox"
                  aria-label={`${label} ${JSON.stringify(path)}`}
                  checked={selected.has(path)}
                  onChange={(event) =>
                    update(togglePath(selected, path, event.currentTarget.checked))
                  }
                />
                {label}
              </label>
            ))}
        </div>
      ))}
    </div>
  );
}
