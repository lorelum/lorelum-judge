import type { WorkspaceCandidate } from "@lorelum/judge-workflow";

export type InventoryPath = Pick<
  WorkspaceCandidate,
  "path" | "origin" | "status" | "exclusionReason"
>;
const origins = { committed: "已提交", modified: "已修改", untracked: "未跟踪" };
const statuses = { present: "已纳入", deleted: "已删除", excluded: "已排除" };

export function WorkspaceInventory({
  candidates,
  readPaths,
  writePaths,
  setReadPaths,
  setWritePaths,
}: {
  candidates: InventoryPath[];
  readPaths: string[];
  writePaths: string[];
  setReadPaths: (paths: string) => void;
  setWritePaths: (paths: string) => void;
}) {
  const controls = [
    ["读取", new Set(readPaths), setReadPaths],
    ["写入", new Set(writePaths), setWritePaths],
  ] as const;
  return (
    <div className="path-list">
      {candidates.map(({ path, status, origin, exclusionReason }) => (
        <div className="permission-path" key={path}>
          <span>
            {path}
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
                  aria-label={`${label} ${path}`}
                  checked={selected.has(path)}
                  onChange={(event) => {
                    const paths = new Set(selected);
                    if (event.currentTarget.checked) paths.add(path);
                    else paths.delete(path);
                    update([...paths].join("\n"));
                  }}
                />
                {label}
              </label>
            ))}
        </div>
      ))}
    </div>
  );
}
