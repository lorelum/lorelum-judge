import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import {
  type ChangeCoverage,
  changeCoverage,
  concreteMaterialGaps,
} from "./reading-material-gaps.js";
import { observationBrief } from "./reading-observation-brief.js";
import { projectObservations } from "./reading-observations.js";
import {
  hasEvaluationMismatch,
  invalidEvaluationMessage,
  pinnedSourceLimitation,
} from "./review-validity.js";

/** Reader model for the stored report, separate from the formal record. */
export function readEvaluation(report: CodeEvaluationReport, coverage?: ChangeCoverage | string) {
  const stopped =
    report.status === "cancelled"
      ? "评价已取消。"
      : report.status === "failed"
        ? report.issues.some((issue) => issue.code === "timeout")
          ? "评价超时。"
          : "评价未完成。"
        : "";
  if (!report.result) return `${stopped}没有形成评价结果，不能据此判断代码有没有问题。`;
  if (hasEvaluationMismatch(report)) return invalidEvaluationMessage;

  const notes = [concreteMaterialGaps(report)];
  if (!report.source.consistent || report.issues.some((issue) => issue.code === "source_changed"))
    notes.push("来源已变化，结论只对应当时检查的版本。");
  else if (report.issues.some((issue) => issue.code === "verification_unavailable"))
    notes.push("未能确认当前版本是否仍与审查时一致。");
  const recovery = report.evidenceRecovery;
  const recovered =
    recovery?.observation && report.result.pending.find((entry) => entry.id === recovery.pendingId);
  for (const line of report.limitations) {
    if (
      line.startsWith("补读记录：") &&
      (!recovered || !line.startsWith(`补读记录：${recovered.question} — `))
    )
      notes.push(line);
  }
  if (report.limitations.includes(pinnedSourceLimitation)) notes.push(pinnedSourceLimitation);
  const saved = report.source.issues.find((issue) => issue.code === "saved_pull_unverified");
  if (saved) notes.push(saved.message);
  return observationBrief(projectObservations(report, report.result), {
    stopped,
    partial: report.status !== "completed",
    coverage: coverage ?? changeCoverage(report),
    notes,
  });
}
