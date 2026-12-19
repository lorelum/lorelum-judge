import type { DeveloperIssueCard, DeveloperIssueLocation, VerdictBadge } from "@judge/core";
import { useEffect, useState } from "react";
import type { ActiveRunView } from "../server/state.js";
import { InlineMarkdown } from "./MarkdownText.js";

interface PrReportViewProps {
  readonly run: ActiveRunView;
  readonly busy: boolean;
  readonly configured: boolean;
  readonly cooldownUntilMs?: number;
  readonly onResume: () => void;
  readonly onRetryPr: () => void;
}

const BADGE_TEXT: Record<VerdictBadge, string> = {
  blocking: "存在阻塞",
  changes_requested: "建议修改",
  no_blocking: "未发现阻塞",
  partial: "部分完成",
  failed: "未能完成",
  cancelled: "已停止",
};

const SEVERITY_TEXT: Record<DeveloperIssueCard["severity"], string> = {
  high: "阻塞",
  medium: "建议修改",
  low: "提示",
};

const ATTRIBUTION_TEXT: Record<DeveloperIssueCard["attribution"], string> = {
  introduced: "本次引入",
  amplified: "本次放大",
  pre_existing: "原有问题",
  undetermined: "待确认归因",
};

function formatLoc(loc: DeveloperIssueLocation): string {
  const lines =
    loc.startLine === loc.endLine ? `${loc.startLine}` : `${loc.startLine}-${loc.endLine}`;
  return loc.side === "old" ? `${loc.path}:${lines} (old)` : `${loc.path}:${lines}`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function PrReportView({
  run,
  busy,
  configured,
  cooldownUntilMs,
  onResume,
  onRetryPr,
}: PrReportViewProps) {
  const [copiedReport, setCopiedReport] = useState(false);
  const [copiedTech, setCopiedTech] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const effectiveCooldownUntil = cooldownUntilMs ?? run.failureCard?.cooldownUntilMs;
  const remainingCooldown =
    effectiveCooldownUntil !== undefined
      ? Math.max(0, Math.ceil((effectiveCooldownUntil - nowMs) / 1000))
      : 0;

  useEffect(() => {
    setNowMs(Date.now());
    if (!effectiveCooldownUntil || effectiveCooldownUntil <= Date.now()) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [effectiveCooldownUntil]);

  const report = run.report;
  const failureCard = run.failureCard;

  if (!report && !failureCard) return null;

  const handleCopyReport = async () => {
    if (!run.reportMarkdown) return;
    const ok = await copyToClipboard(run.reportMarkdown);
    if (ok) {
      setCopiedReport(true);
      window.setTimeout(() => setCopiedReport(false), 1800);
    }
  };

  const handleCopyTech = async () => {
    if (!failureCard) return;
    const ok = await copyToClipboard(failureCard.technicalDetails);
    if (ok) {
      setCopiedTech(true);
      window.setTimeout(() => setCopiedTech(false), 1800);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* 第 1 层：顶部结论栏 */}
      {report && (
        <section className="verdict-card" aria-label="审查结论">
          <div className="verdict-top">
            <div className="verdict-title-group">
              <span className={`badge badge-${report.badge}`}>{BADGE_TEXT[report.badge]}</span>
              <span className="verdict-headline">{report.headline}</span>
            </div>
            {run.reportMarkdown && (
              <button type="button" className="btn btn-sm" onClick={handleCopyReport}>
                {copiedReport ? "已复制" : report.badge === "partial" ? "复制当前结果" : "复制报告"}
              </button>
            )}
          </div>
          <div className="verdict-summary">
            {report.summarySentences.map((s) => (
              <p key={s}>{s}</p>
            ))}
          </div>
        </section>
      )}

      {/* 单一清爽故障卡（中途失败/限流/停止时展示） */}
      {failureCard && (
        <section className="failure-card" aria-label="中断与恢复提示">
          <h4>{failureCard.title}</h4>
          <p>{failureCard.summary}</p>
          <p style={{ color: "var(--text-muted)" }}>{failureCard.nextStep}</p>
          <div className="failure-actions">
            {failureCard.canResume ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || remainingCooldown > 0}
                onClick={onResume}
              >
                {remainingCooldown > 0
                  ? `从中断处继续（${remainingCooldown} 秒后可用）`
                  : "从中断处继续"}
              </button>
            ) : (
              run.pullUrl && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy || !configured || remainingCooldown > 0}
                  onClick={onRetryPr}
                >
                  {remainingCooldown > 0
                    ? `重新审查该 PR（${remainingCooldown} 秒后可用）`
                    : "重新审查该 PR"}
                </button>
              )
            )}
          </div>
          <details className="disclosure">
            <summary>技术详情（可复制）</summary>
            <div style={{ marginTop: 6 }}>
              <button type="button" className="btn btn-sm" onClick={handleCopyTech}>
                {copiedTech ? "已复制技术详情" : "复制技术详情"}
              </button>
              <pre className="code-block">{failureCard.technicalDetails}</pre>
            </div>
          </details>
        </section>
      )}

      {/* 第 2 层：问题卡片列表 */}
      {report && (
        <>
          <h3 className="section-heading">
            {run.status === "running"
              ? `已确认发现（实时更新 · 当前 ${report.issues.length} 项）`
              : `问题列表（${report.issues.length}）`}
          </h3>

          {report.issues.length === 0 ? (
            <div
              className="card card-body"
              style={{ color: "var(--text-muted)", fontSize: "13px" }}
            >
              {run.status === "running"
                ? "当前已完成主题暂未发现需要报告的代码缺陷，其余主题继续审查中…"
                : "暂无已确认的代码缺陷。"}
            </div>
          ) : (
            report.issues.map((issue, idx) => (
              <article key={issue.id} className="issue-card">
                <div className="issue-header">
                  <div className="issue-title-line">
                    <span>{idx + 1}.</span>
                    <span className={`badge badge-${issue.severity}`}>
                      {SEVERITY_TEXT[issue.severity]}
                    </span>
                    <span>{issue.title}</span>
                  </div>
                  <span className="badge badge-neutral">{ATTRIBUTION_TEXT[issue.attribution]}</span>
                </div>

                <div className="issue-loc">{issue.locations.map(formatLoc).join("  ·  ")}</div>

                <div className="issue-fields">
                  <div>
                    <span className="issue-field-label">触发条件：</span>
                    <InlineMarkdown text={issue.condition} />
                  </div>
                  <div>
                    <span className="issue-field-label">实际后果：</span>
                    <InlineMarkdown text={issue.impact} />
                  </div>
                  <div>
                    <span className="issue-field-label">处理方向：</span>
                    <InlineMarkdown text={issue.direction} />
                  </div>
                </div>

                {issue.quote && (
                  <details className="disclosure">
                    <summary>查看原始依据（固定版本源码）</summary>
                    <pre className="code-block">{issue.quote}</pre>
                  </details>
                )}
              </article>
            ))
          )}

          {/* 第 3 层：待确认事项 */}
          <section className="pending-card" aria-label="待确认事项">
            <h3 className="section-heading" style={{ marginTop: 0 }}>
              待确认事项
            </h3>
            <div className="pending-group">
              <h4>需要作者确认</h4>
              {report.pending.authorDecisions.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>无</div>
              ) : (
                <ul>
                  {report.pending.authorDecisions.map((item) => (
                    <li key={item.id}>
                      <strong>
                        <InlineMarkdown text={item.question} />
                      </strong>{" "}
                      — <InlineMarkdown text={item.reason} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="pending-group">
              <h4>未运行验证 / 范围提示</h4>
              <ul>
                {report.pending.unrunAndScopeNotes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          </section>

          {/* 第 4 层：底部折叠的检查范围与版本 */}
          <section className="scope-footer" aria-label="检查范围与版本">
            <details className="disclosure">
              <summary>
                检查范围与版本 ·{" "}
                <span className="mono">
                  {report.scope.baseSha.slice(0, 7)} → {report.scope.headSha.slice(0, 7)}
                </span>{" "}
                · 采集 {report.scope.collectedPaths}/{report.scope.totalChangedPaths} 文件 · 已审{" "}
                {report.scope.reviewedPaths}/{report.scope.totalChangedPaths}{" "}
                变更文件（静态审查，未执行代码）
              </summary>
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                <div className="mono">
                  base: {report.scope.baseSha}
                  <br />
                  merge-base: {report.scope.mergeBaseSha}
                  <br />
                  head: {report.scope.headSha}
                </div>
                <div>{report.scope.disclaimer}</div>
                <ul className="file-status-list">
                  {report.scope.fileStatuses.map((f) => (
                    <li key={f.path} className="mono">
                      [{f.status}] {f.path}
                      {f.reason ? ` — ${f.reason}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          </section>
        </>
      )}
    </div>
  );
}
