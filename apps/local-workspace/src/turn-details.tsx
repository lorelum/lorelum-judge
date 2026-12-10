import { Button } from "@lorelum/lumen-ui/components/button";
import { useState } from "react";
import type { ReviewProgress } from "./workspace-contract.js";

export function CopyReportText({ text, label }: { text: string; label: string }) {
  const [notice, setNotice] = useState<{ text: string; message: string } | null>(null);
  return (
    <>
      <Button
        size="sm"
        variant="flat"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setNotice({ text, message: "已复制" });
          } catch {
            setNotice({ text, message: "复制失败，可选中文字复制。" });
          }
        }}
      >
        {label}
      </Button>
      <span role="status">{notice?.text === text ? notice.message : ""}</span>
    </>
  );
}

export function TurnActivity({ progress, now }: { progress: ReviewProgress; now: number }) {
  const elapsed = Math.max(0, Math.floor(((progress.endedAt ?? now) - progress.startedAt) / 1000));
  const stage =
    progress.endedAt !== undefined
      ? "任务结束"
      : progress.modelPending
        ? "等待模型回复"
        : progress.githubPending
          ? "读取 GitHub"
          : "处理中";
  return (
    <section className="review-activity" aria-label="本轮调用记录">
      <span>
        {stage} · 用时 {elapsed} 秒
      </span>
      {progress.endedAt !== undefined && !progress.githubRequests && !progress.modelRequests && (
        <p>本轮未调用 GitHub API 或模型。</p>
      )}
      {(["github", "model"] as const).map((kind) => {
        const count = kind === "github" ? progress.githubRequests : progress.modelRequests;
        if (!count) return null;
        const calls = progress.operations?.filter((call) => call.kind === kind) ?? [];
        return (
          <details key={kind}>
            <summary>
              {kind === "github" ? "GitHub API" : "模型调用"} · {count} 次
            </summary>
            {count > calls.length && <p>显示最近 {calls.length} 次调用</p>}
            <ol aria-label={kind === "github" ? "GitHub API 调用记录" : "模型调用记录"}>
              {calls.map((call) => (
                <li key={call.id}>
                  <code>{call.label}</code>
                  <span className="activity-status">
                    {
                      {
                        running: "进行中",
                        completed: "已返回",
                        failed: "失败",
                        cancelled: "已取消",
                      }[call.status]
                    }
                    {call.httpStatus !== undefined && ` · HTTP ${call.httpStatus}`}
                    {call.durationMs !== undefined
                      ? ` · ${(call.durationMs / 1000).toFixed(1)} 秒`
                      : call.status === "running" && call.startedAt !== undefined
                        ? ` · ${Math.max(0, Math.floor((now - call.startedAt) / 1000))} 秒`
                        : ""}
                  </span>
                </li>
              ))}
            </ol>
          </details>
        );
      })}
    </section>
  );
}
