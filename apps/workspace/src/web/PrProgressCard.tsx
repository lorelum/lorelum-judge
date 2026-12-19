import { useEffect, useState } from "react";
import type { ActiveRunView } from "../server/state.js";

interface PrProgressCardProps {
  readonly run: ActiveRunView;
  readonly busy: boolean;
  readonly onStop: () => void;
}

function formatAgo(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec <= 1) return "刚刚收到响应";
  return `${diffSec} 秒前收到响应`;
}

export function PrProgressCard({ run, busy, onStop }: PrProgressCardProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const isActive = run.status === "fetching" || run.status === "running";

  useEffect(() => {
    if (!isActive) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isActive]);

  const elapsedSec = Math.max(0, Math.floor(((run.finishedAt ?? nowMs) - run.startedAt) / 1000));
  const ov = run.overview;
  const shortRange = ov
    ? `${ov.baseSha.slice(0, 7)} → ${ov.headSha.slice(0, 7)}`
    : "读取固定版本中…";

  return (
    <section className="card" aria-label="PR 审查进度">
      <div className="card-header">
        <div style={{ minWidth: 0 }}>
          <h3 className="pr-title">{ov ? ov.title : "正在读取公开 PR 信息…"}</h3>
          <div className="pr-meta">
            <a
              className="pr-link"
              href={run.pullUrl}
              target="_blank"
              rel="noreferrer"
              title={run.pullUrl}
            >
              {ov ? `${ov.owner}/${ov.repo}#${ov.number}` : run.pullUrl}
            </a>
            <span>·</span>
            <span className="mono">{shortRange}</span>
            <span>·</span>
            <span>{run.tier === "standard" ? "标准审查" : "快速速览"}</span>
            {ov && (
              <>
                <span>·</span>
                <span>
                  核心代码 {ov.fileCounts.core} / 测试 {ov.fileCounts.test} / 文档配置{" "}
                  {ov.fileCounts.docsConfig}
                </span>
              </>
            )}
          </div>
          {run.focus && (
            <div className="pr-meta" style={{ color: "var(--accent)" }}>
              重点排查：{run.focus}
            </div>
          )}
        </div>
        {(isActive || busy) && (
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={onStop}
            title="停止当前审查（快捷键 Esc）"
          >
            停止 (Esc)
          </button>
        )}
      </div>

      {run.themes.length > 0 ? (
        <ul className="theme-list">
          {run.themes.map((theme, idx) => {
            const isCurrent = run.currentThemeId === theme.id && theme.status === "running";
            const hb = isCurrent && run.heartbeat?.themeId === theme.id ? run.heartbeat : undefined;

            let rightText = `等待中（${theme.fileCount} 个文件）`;
            if (theme.status === "completed") {
              rightText = `已完成 · 发现 ${theme.issueCount} 项${
                theme.durationMs !== undefined ? ` · ${(theme.durationMs / 1000).toFixed(1)}s` : ""
              }`;
            } else if (theme.status === "failed") {
              rightText = "未通过 / 中断";
            } else if (theme.status === "cancelled") {
              rightText = "已停止";
            } else if (theme.status === "running") {
              if (!hb || hb.phase === "connecting") {
                rightText = "正在连接模型服务…";
              } else if (hb.phase === "thinking") {
                rightText = `已连接，模型思考中 · ${formatAgo(hb.lastEventAt, nowMs)}`;
              } else {
                rightText = `正在生成发现 · ${formatAgo(hb.lastEventAt, nowMs)}`;
              }
            }

            const icon =
              theme.status === "completed"
                ? "✓"
                : theme.status === "running"
                  ? "●"
                  : theme.status === "failed"
                    ? "✗"
                    : "○";

            return (
              <li
                key={theme.id}
                className={`theme-row ${theme.status === "running" ? "running" : ""}`}
              >
                <div className="theme-left">
                  <span className={`theme-icon ${theme.status}`}>{icon}</span>
                  <span>
                    主题 {idx + 1}/{run.themes.length}：{theme.title}
                  </span>
                </div>
                <span className="theme-right">{rightText}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="card-body" style={{ color: "var(--text-muted)", fontSize: "13px" }}>
          {run.status === "fetching"
            ? "正在从 GitHub 锁定固定版本并采集变更文件（零模型调用）…"
            : run.status === "failed"
              ? "PR 读取或准备未完成，尚未进入主题审查。"
              : run.status === "cancelled"
                ? "审查已在读取阶段停止。"
                : "本轮未生成可送审的审查主题。"}
        </div>
      )}

      <div className="card-footer">
        <span>{isActive ? `已运行 ${elapsedSec} 秒` : `总用时 ${elapsedSec} 秒`}</span>
        <details className="disclosure">
          <summary>运行详情</summary>
          <div style={{ marginTop: 6, textAlign: "right" }}>
            GitHub API：{run.githubRequestCount} 次 · 模型调用：{run.modelRequestCount} 次
            {run.heartbeat && (
              <>
                {" "}
                · 最近 HTTP {run.heartbeat.httpStatus ?? "—"} · 已收 {run.heartbeat.bytesReceived}{" "}
                字节 · {run.heartbeat.sseEventCount} 帧
              </>
            )}
          </div>
        </details>
      </div>
    </section>
  );
}
