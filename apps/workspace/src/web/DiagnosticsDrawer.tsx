import { useCallback, useEffect, useState } from "react";
import {
  fetchRecentRuns,
  type ModelHealthCheckReport,
  type PublicWorkspaceState,
  runHealthCheck,
  type SanitizedRunRecord,
} from "./api.js";

interface DiagnosticsDrawerProps {
  readonly state: PublicWorkspaceState;
  readonly onStateUpdate: (next: PublicWorkspaceState) => void;
  readonly onClose: () => void;
}

const LIGHT_DOT_CLASS: Record<"pass" | "fail" | "skipped", string> = {
  pass: "ready",
  fail: "danger",
  skipped: "warn",
};

const LIGHT_LABEL: Record<"pass" | "fail" | "skipped", string> = {
  pass: "通过",
  fail: "失败",
  skipped: "未执行",
};

const BADGE_LABEL: Record<string, string> = {
  blocking: "存在阻塞",
  changes_requested: "建议修改",
  no_blocking: "未发现阻塞",
  partial: "部分完成",
  failed: "未能完成",
  cancelled: "已停止",
};

function formatClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function DiagnosticsDrawer({ state, onStateUpdate, onClose }: DiagnosticsDrawerProps) {
  const [health, setHealth] = useState<ModelHealthCheckReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);

  const [runs, setRuns] = useState<readonly SanitizedRunRecord[]>([]);
  const [journalUnavailable, setJournalUnavailable] = useState(state.journalUnavailable);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetchRecentRuns();
      setRuns(res.runs);
      setJournalUnavailable(res.journalUnavailable);
    } catch {
      /* 忽略刷新错误 */
    }
  }, []);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  const handleRunHealth = async () => {
    setChecking(true);
    setHealthError(null);
    try {
      const res = await runHealthCheck();
      setHealth(res.report);
      onStateUpdate(res.state);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : "体检请求失败");
    } finally {
      setChecking(false);
    }
  };

  const handleCopyRun = async (record: SanitizedRunRecord) => {
    try {
      await navigator.clipboard.writeText(record.copyableText);
      setCopiedId(record.runId);
      window.setTimeout(() => setCopiedId(null), 1800);
    } catch {
      /* 忽略剪贴板权限错误 */
    }
  };

  return (
    <div className="drawer-backdrop" role="dialog" aria-modal="true" aria-label="诊断抽屉">
      <aside className="drawer">
        <div className="card-header">
          <h3 className="pr-title">诊断 · 模型体检与最近运行记录</h3>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="drawer-scroll">
          {/* 1. 三灯一键体检（绝不裸贴样例源代码） */}
          <section className="card">
            <div className="card-header">
              <div>
                <h4 style={{ margin: 0, fontSize: 14 }}>模型体检</h4>
                <div className="field-hint" style={{ marginTop: 4 }}>
                  {state.model.configured
                    ? `当前配置：${state.model.model}（协议：${state.model.wireApi}，思考模式：${
                        state.model.thinkingMode === "disabled" ? "关闭深度思考" : "默认"
                      }）· ${state.model.endpoint}`
                    : "尚未配置模型，请先打开「模型设置」。"}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!state.model.configured || state.busy || checking}
                onClick={() => void handleRunHealth()}
              >
                {checking ? "体检中…" : "开始体检"}
              </button>
            </div>
            <div className="card-body">
              <div className="field-hint">
                按当前实际模型与思考配置发送一次内置极简验证，绝不发送任何对话、PR 或本机文件。
              </div>

              {healthError && (
                <div className="banner banner-error" style={{ marginTop: 10 }}>
                  {healthError}
                </div>
              )}

              {health && (
                <div className="lights-list">
                  {(
                    [
                      ["连接与鉴权", health.lights.auth],
                      ["流式传输", health.lights.stream],
                      ["结构化输出", health.lights.structured],
                    ] as const
                  ).map(([label, item]) => (
                    <div key={label} className="light-row">
                      <span className="light-label">
                        <span className={`status-dot ${LIGHT_DOT_CLASS[item.status]}`} />
                        {label}
                      </span>
                      <span
                        className={`badge ${
                          item.status === "pass"
                            ? "badge-no_blocking"
                            : item.status === "fail"
                              ? "badge-blocking"
                              : "badge-neutral"
                        }`}
                      >
                        {LIGHT_LABEL[item.status]}
                      </span>
                      <span>{item.summary}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* 2. 最近 20 条脱敏运行记录 */}
          <section className="card">
            <div className="card-header">
              <h4 style={{ margin: 0, fontSize: 14 }}>最近运行记录（最多 20 条）</h4>
              <button type="button" className="btn btn-sm" onClick={() => void loadRuns()}>
                刷新
              </button>
            </div>
            <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {journalUnavailable && (
                <div className="banner" style={{ fontSize: 12.5 }}>
                  本机运行记录目录当前不可写，已自动改用内存暂存，不影响正常审查与复制报告。
                </div>
              )}

              {runs.length === 0 ? (
                <div className="field-hint">暂无运行记录。</div>
              ) : (
                runs.map((rec) => {
                  const expanded = expandedRunId === rec.runId;
                  return (
                    <div key={rec.runId} className="run-record-item">
                      <button
                        type="button"
                        className="run-record-btn"
                        onClick={() => setExpandedRunId(expanded ? null : rec.runId)}
                      >
                        <div className="run-record-main">
                          <div className="run-record-title">
                            <strong>#{rec.prNumber}</strong> {rec.prTitle}
                          </div>
                          <div className="run-record-meta">
                            {formatClock(rec.finishedAt)} ·{" "}
                            <span className="mono">{rec.model}</span>
                          </div>
                        </div>
                        <span className={`badge badge-${rec.badge}`}>
                          {BADGE_LABEL[rec.badge] ?? rec.badge}
                        </span>
                      </button>
                      {expanded && (
                        <div style={{ padding: "0 12px 12px" }}>
                          <div style={{ marginBottom: 6 }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => void handleCopyRun(rec)}
                            >
                              {copiedId === rec.runId ? "已复制诊断" : "复制诊断"}
                            </button>
                          </div>
                          <pre className="code-block">{rec.copyableText}</pre>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>
      </aside>
    </div>
  );
}
