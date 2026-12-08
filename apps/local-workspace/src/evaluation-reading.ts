import type { CodeEvaluationReport, CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";

const attribution = {
  introduced: "本次改动引入",
  amplified: "本次改动加重或暴露了原有问题",
  pre_existing: "改动前已存在",
  undetermined: "不能确定是否由本次改动引起",
  not_applicable: "不归因于本次改动",
} as const;

const severity = { high: 0, medium: 1, low: 2 } as const;
const followUp = {
  supported: "已有依据支持这条意见",
  conditional: "这条意见在一定条件下成立",
  unsupported: "现有材料不支持这条意见",
  unresolved: "这条意见仍无法确认",
  resolved: "复查时已不再出现原问题",
  persists: "复查时原问题仍存在",
} as const;

function finding(problem: CodeProblem, comparison: boolean): string {
  const title = problem.title.trim();
  const condition = problem.condition.trim();
  const impact = problem.impact.trim();
  // Join a dependent “……时。” clause to its recorded consequence, keeping qualifiers like “可能”.
  const body =
    condition !== impact && /时[。.]?$/.test(condition)
      ? `${condition.replace(/[。.]$/, "")}，${impact}`
      : [...new Set([condition, impact])].filter((part) => part && part !== title).join(" ");
  return [comparison ? `${attribution[problem.attribution]}：${title}` : title, body]
    .filter(Boolean)
    .join("\n");
}

function locations(problem: CodeProblem, sources: ReadonlyMap<string, CodeSourceItem>): string {
  const places = new Set<string>();
  for (const { itemId, startLine, endLine } of problem.locations) {
    const source = sources.get(itemId);
    if (!source) continue;
    const side = source.side === "old" ? "（修改前）" : source.side === "new" ? "（修改后）" : "";
    const range = startLine === endLine ? `${startLine}` : `${startLine}–${endLine}`;
    places.add(`${source.path}:${range}${side}`);
  }
  return places.size ? `位置：${[...places].join("；")}` : "";
}

function materialLimit(report: CodeEvaluationReport, sources: ReadonlyMap<string, CodeSourceItem>) {
  const missing = report.source.omitted[0];
  if (missing) return `有材料未能取得，例如 ${missing}。`;
  const attempts = report.execution?.attempts;
  // A different attempt may have inspected the rest of the same file.
  if (attempts?.length === 1) {
    for (const entry of attempts[0].evidenceBundle?.items ?? []) {
      const source = sources.get(entry.id);
      if (!source || source.role !== "target") continue;
      if (entry.render?.state === "truncated" || entry.render?.state === "withheld")
        return `评价时没有看到 ${source.path} 的全部内容。`;
    }
  }
  const fragment = report.source.items.find((item) => item.role === "target" && !item.complete);
  return fragment ? `这次只取得了 ${fragment.path} 的片段。` : "";
}

/** Reader text for the stored report, independent of the formal renderer and of live session state. */
export function readEvaluation(report: CodeEvaluationReport): { summary: string; details: string } {
  const summary: string[] = [];
  const details: string[] = [];
  const result = report.result;
  if (report.status === "cancelled") summary.push("评价已取消。");
  else if (report.status === "failed") {
    const timedOut = report.issues.some((issue) => issue.code === "timeout");
    summary.push(timedOut ? "评价超时。" : "评价未完成。");
  }
  if (!result) {
    summary.push("没有形成评价结果，不能据此判断代码有没有问题。");
    return { summary: summary.join(""), details: "" };
  }
  if (summary.length) summary[0] += "以下仅是停止前取得的观察。";

  const comparison = report.source.comparisons.length > 0;
  const sources = new Map(report.source.items.map((item) => [item.id, item]));
  const isPrimary = (p: CodeProblem) =>
    !comparison || p.attribution === "introduced" || p.attribution === "amplified";
  const ordered = [...result.problems].sort(
    (a, b) =>
      Number(isPrimary(b)) - Number(isPrimary(a)) || severity[a.severity] - severity[b.severity],
  );
  const primary = ordered.find(isPrimary);
  const independent = new Set(
    result.summary.filter((s) => !s.problemIds.length).map((s) => s.text.trim()),
  );
  for (const p of ordered) {
    for (const text of [p.title, p.condition, p.impact, p.rationale])
      independent.delete(text.trim());
  }

  // Pending observations pair the open question with its missing premise. Prefer those to
  // repeated criterion explanations; do not turn an unknown or insufficient verdict into a finding.
  const gaps = new Set<string>();
  const pendingText = new Set<string>();
  for (const pending of result.pending) {
    const parts = new Set([pending.question.trim(), pending.reason.trim()]);
    gaps.add([...parts].join(" "));
    for (const text of parts) pendingText.add(text);
  }
  for (const verdict of result.verdicts) {
    const reason = verdict.rationale?.trim();
    if (
      (verdict.verdict === "unknown" || verdict.verdict === "insufficient") &&
      reason &&
      !pendingText.has(reason)
    )
      gaps.add(reason);
  }
  for (const text of pendingText) independent.delete(text);
  for (const text of gaps) independent.delete(text);
  const [firstGap, ...remainingGaps] = gaps;
  if (primary) {
    summary.push(finding(primary, comparison));
    details.push(locations(primary, sources));
  } else {
    const adverse = result.verdicts.filter((v) => ["unmet", "weak", "worse"].includes(v.verdict));
    // “Adequate” can record a limited shortcoming, but is not by itself evidence of a defect.
    const concerns = adverse.length
      ? adverse
      : result.verdicts.filter((v) => v.verdict === "adequate");
    if (comparison) summary.push("在已检查的改动中，未确认有本次新增或加重的问题。");
    if (concerns.length && !ordered.length) {
      // A verdict may describe a limitation without establishing a discrete (or newly introduced) defect.
      const reasons = new Set<string>();
      for (const verdict of concerns) {
        const reason =
          verdict.rationale?.trim() ||
          result.summary.find((s) => s.criterionIds.includes(verdict.criterionId))?.text.trim();
        if (reason) {
          reasons.add(reason);
          independent.delete(reason);
        }
      }
      const [first, ...rest] = reasons;
      summary.push(
        first
          ? `报告没有单独列出具体问题。判断依据：${first}`
          : "部分要求或标准未得到充分支持，但报告没有单独列出具体问题。",
      );
      details.push(...rest);
    } else if (!ordered.length && !firstGap) {
      const recorded =
        independent.values().next().value ||
        result.verdicts
          .find((v) => (v.verdict === "met" || v.verdict === "strong") && v.rationale)
          ?.rationale?.trim();
      if (recorded) {
        summary.push(recorded);
        independent.delete(recorded);
      } else if (!comparison) summary.push("已检查的材料中没有单独列出的具体问题。");
    }
  }
  if (firstGap) summary.push(`还不能确认：${firstGap}`);
  const limit = materialLimit(report, sources);
  if (limit) (firstGap ? details : summary).push(limit);

  for (const problem of ordered) {
    if (problem !== primary) {
      const body = [finding(problem, comparison), locations(problem, sources)];
      details.push(body.filter(Boolean).join("\n"));
    }
  }
  if (remainingGaps.length) details.push(`其他待核实事项：\n${remainingGaps.join("\n")}`);
  for (const item of result.followUps) {
    const origin = sources.get(item.reference)?.path;
    details.push(`${origin ? `${origin}：` : ""}${followUp[item.outcome]}。${item.rationale}`);
  }
  details.push(...independent);
  if (!report.source.consistent || report.issues.some((issue) => issue.code === "source_changed"))
    summary.push("来源已变化，以上观察只对应当时检查的版本。");
  else if (report.issues.some((issue) => issue.code === "verification_unavailable"))
    summary.push("未能确认当前版本是否仍与审查时一致。");
  summary.push(
    report.status === "partial"
      ? "这次检查不完整，结论只适用于已审阅的材料；没有运行代码或测试。"
      : "结论只适用于已审阅的材料；没有运行代码或测试。",
  );
  return { summary: summary.join("\n\n"), details: details.filter(Boolean).join("\n\n") };
}
