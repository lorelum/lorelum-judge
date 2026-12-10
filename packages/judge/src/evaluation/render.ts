import {
  type CodeEvaluationReport,
  type CodeProblem,
  type CodeSourceItem,
  type EvidenceBundle,
  projectVisibleCodeSource,
} from "@lorelum/judge-protocol";
import { evidenceSummary, locationText, plain, sourceName } from "../report-sources.js";
import { SAVED_PULL_UNVERIFIED } from "../sources/saved-pull.js";
import { completionLimitations } from "./finalize.js";
import { CODE_STANDARDS } from "./plan.js";

export const CODE_REPORT_RENDERER_VERSION = "lorelum.judge.code-report-renderer/v9";

const severity = { high: "重要影响", medium: "局部影响", low: "有限影响" } as const;
const attribution = {
  introduced: "本次变更引入",
  amplified: "本次变更扩大或暴露的原有风险",
  pre_existing: "上下文中的既有问题",
  undetermined: "尚不能确定是否由本次变更引入",
  not_applicable: "",
} as const;
const followUp = {
  supported: "意见成立",
  conditional: "在说明的条件下成立",
  unsupported: "现有依据不支持该意见",
  unresolved: "尚无法确认",
  resolved: "本次代码中原问题已不存在",
  persists: "原问题仍存在",
} as const;

const verdictLabels: Record<string, string> = {
  strong: "符合本项标准",
  adequate: "部分符合本项标准",
  weak: "未达到本项标准",
  met: "满足要求",
  unmet: "不满足要求",
  unknown: "无法判断",
  insufficient: "依据不足",
};

function versionText(version: string): string {
  if (/^[a-f0-9]{40,64}$/i.test(version)) return version.slice(0, 12);
  if (version.startsWith("index:")) return "捕获的暂存区";
  if (version.startsWith("working")) return "捕获的工作区";
  if (version === "empty-tree") return "无旧版本";
  return "提供的内容快照";
}

const messages: Record<string, string> = {
  patch_only: "只取得了提供的 diff；新旧侧位置由 diff 声明，不表示已读取完整文件。",
  source_changed: completionLimitations.source_changed,
  disclosure_not_authorized: "尚未获准将读取的内容发送给所配置模型，因此没有进行模型评价。",
  outside_root: "补查路径超出允许读取的目录，未读取该内容。",
  repository_not_authorized: "该仓库不在允许读取的范围内。",
  ambiguous_ref: "链接存在多个有效的版本与路径解释，尚不能确定评价对象。",
  cancelled: completionLimitations.cancelled,
  timeout: completionLimitations.timeout,
  verification_unavailable: "未能完成来源核验；这不表示已证实内容变化，也不能保证来源仍是最新。",
  binary_or_encoding: "材料不是可读取的 UTF-8 文本，未作代码评价。",
  binary_unavailable: "二进制内容未作文本代码评价。",
  symlink: "未跟随目录或文件链接。",
  symlink_not_followed: "未跟随仓库中的文件链接。",
  submodule_unavailable: "仅观察到子模块引用，未进入子模块评价。",
  lfs_unavailable: "只取得 LFS 指针，未取得其引用的内容。",
  lfs_pointer: "只取得 LFS 指针，未取得其引用的内容。",
  side_unavailable: "请求的版本侧不可用，未取得该侧的补查资料。",
  http_404: "资料不存在或当前访问权限不足，未能取得。",
  http_403: "来源服务拒绝访问，可能缺少权限或达到访问限制。",
  http_429: "来源服务限制了请求频率。",
  network_unavailable: "来源服务连接失败。",
  file_limit: "单个文件超过读取字节上限。",
  byte_limit: "来源读取的总字节预算已用尽。",
  byte_or_file_limit: "已取得材料达到数量或字节上限。",
  entry_limit: "来源目录条目达到枚举上限。",
  request_limit: "来源请求次数达到上限。",
  response_limit: "来源服务的单次响应超过字节上限。",
  tree_incomplete: "仓库目录未完整列出。",
  comparison_incomplete: "版本间的变更清单不完整。",
  list_incomplete: "目录列表不完整。",
  search_incomplete: "未能搜索完整目录。",
  missing_follow_up: completionLimitations.missing_follow_up,
  unknown_follow_up: completionLimitations.unexpected_follow_up,
};

function appendProblems(
  lines: string[],
  title: string,
  problems: readonly CodeProblem[],
  sources: ReadonlyMap<string, CodeSourceItem>,
  notes: ReadonlyMap<string, readonly string[]>,
): void {
  if (!problems.length) return;
  lines.push(`## ${title}`);
  const rank = { high: 0, medium: 1, low: 2 } as const;
  // A shared location can contain independent defects. Share its metadata only;
  // combine titles under one explanation only when all three body fields match.
  const groups = new Map<string, CodeProblem[]>();
  for (const problem of [...problems].sort((a, b) => rank[a.severity] - rank[b.severity])) {
    const locations = problem.locations.map((loc) => [loc.itemId, loc.startLine, loc.endLine]);
    const key = JSON.stringify([problem.severity, problem.attribution, locations]);
    const group = groups.get(key);
    if (group) group.push(problem);
    else groups.set(key, [problem]);
  }
  const sharedAttribution = problems.every((p) => p.attribution === problems[0]?.attribution);
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;
    const locationIds = new Set(first.locations.map((loc) => loc.itemId));
    const bodies = new Map<string, Map<string, Set<string>>>();
    const byBody = new Map<string, Set<string>>();
    for (const problem of group) {
      const body = `${plain(problem.condition)}\n${plain(problem.impact)}\n\n${plain(problem.rationale)}`;
      for (const note of notes.get(problem.id) ?? []) {
        if (body.includes(note)) continue;
        const paragraphs = byBody.get(body);
        if (paragraphs) paragraphs.add(note);
        else byBody.set(body, new Set([note]));
      }
      const support = evidenceSummary(
        problem.evidenceIds.filter((id) => !locationIds.has(id)),
        sources,
        Infinity,
      );
      let bySupport = bodies.get(body);
      if (!bySupport) {
        bySupport = new Map();
        bodies.set(body, bySupport);
      }
      const titles = bySupport.get(support);
      if (titles) titles.add(plain(problem.title));
      else bySupport.set(support, new Set([plain(problem.title)]));
    }
    for (const [body, bySupport] of bodies) {
      const titles = [...bySupport.values()].flatMap((names) => [...names]);
      lines.push("", `### ${titles.join(" / ")}`, "", body);
      for (const note of byBody.get(body) ?? []) lines.push("", note);
      for (const [support, names] of bySupport) {
        if (!support) continue;
        const owner = bySupport.size === 1 ? "" : `（${[...names].join(" / ")}）`;
        lines.push(`补充依据${owner}：${support}`);
      }
    }
    lines.push(
      "",
      `${group.length > 1 && bodies.size > 1 ? "以上各项的代码位置" : "代码位置"} ${first.locations.map((loc) => locationText(loc, sources)).join("；") || "尚未定位"}`,
      `影响程度 ${severity[first.severity]}`,
    );
    if (!sharedAttribution && attribution[first.attribution])
      lines.push(attribution[first.attribution]);
  }
  const common = problems[0]?.attribution;
  if (sharedAttribution && common && attribution[common])
    lines.push(problems.length > 1 ? `以上发现：${attribution[common]}` : attribution[common]);
}

function projectionSummary(
  items: readonly CodeSourceItem[],
  manifest: EvidenceBundle,
  execution: NonNullable<CodeEvaluationReport["execution"]>,
): string {
  const evidence = new Map(manifest.items.map((item) => [item.id, item]));
  const counts = new Map<string, number>();
  let visibleLines = 0;
  for (const item of items) {
    const entry = evidence.get(item.id);
    const state = entry?.render?.state;
    let label: string;
    if (!entry) label = "无投影记录";
    else if (entry.status === "no_evidence") label = "无证据";
    else if (entry.status === "unavailable") label = "证据不可用";
    else if (state === "withheld") label = "未展示";
    else if (state === undefined && execution.instrument.method.kind === "llm")
      label = "无投影记录";
    else {
      const lineCount = item.endLine === 0 ? 0 : item.endLine - item.startLine + 1;
      const restriction = execution.shownLines?.[item.id];
      let shown = lineCount;
      if (state === "truncated" || restriction !== undefined) {
        const { completeLines } = projectVisibleCodeSource(
          item,
          entry.render,
          execution.instrument.method.kind === "llm" ? "escaped" : "plain",
        );
        shown = completeLines.size;
        if (restriction !== undefined) {
          const allowed = new Set(restriction);
          for (const line of completeLines) if (!allowed.has(line)) shown--;
        }
      }
      visibleLines += shown;
      label = state === "truncated" ? "截断" : shown < lineCount ? "仅展示选定行" : "完整展示";
    }
    if (entry?.status === "contradiction") label += "（证据冲突）";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return `${[...counts].map(([label, count]) => `${label} ${count} 项`).join("，")}，完整可见 ${visibleLines} 行`;
}

function appendScope(lines: string[], report: CodeEvaluationReport): void {
  const targets: CodeSourceItem[] = [];
  const references: CodeSourceItem[] = [];
  for (const item of report.source.items)
    (item.role === "target" ? targets : references).push(item);
  const paths = new Set(targets.map((item) => item.path));
  const acquiredLines = targets.reduce(
    (sum, item) => sum + (item.endLine === 0 ? 0 : item.endLine - item.startLine + 1),
    0,
  );
  lines.push(
    targets.length
      ? `已取得 ${paths.size} 个目标路径，${targets.length} 项材料，共 ${acquiredLines} 行（按片段及新旧侧计）。`
      : completionLimitations.missing_target,
  );
  if (references.length) lines.push(`另取得 ${references.length} 项参考资料。`);
  const execution = report.execution;
  if (execution) {
    for (const [role, items] of [
      ["目标", targets],
      ["参考资料", references],
    ] as const) {
      if (!items.length) continue;
      for (const [index, attempt] of execution.attempts.entries()) {
        const prefix = execution.attempts.length === 1 ? "" : `第 ${index + 1} 次尝试的`;
        const summary = attempt.evidenceBundle
          ? projectionSummary(items, attempt.evidenceBundle, execution)
          : "无正式投影记录";
        lines.push(`${prefix}${role}正式投影：${summary}。`);
      }
    }
  } else if (targets.length || references.length) lines.push("无正式投影记录。");
  if (report.source.omitted.length)
    lines.push(`未覆盖的来源条目共 ${report.source.omitted.length} 项。`);
  for (const comparison of report.source.comparisons)
    lines.push(
      `前后对照：${versionText(comparison.mergeBase ?? comparison.base)} → ${versionText(comparison.head)}。`,
    );
}

function appendReasons(lines: string[], report: CodeEvaluationReport): void {
  const limitations = new Set(report.limitations.map(plain));
  const diagnostics = new Map<string, number>();
  const add = (text: string) => diagnostics.set(text, (diagnostics.get(text) ?? 0) + 1);
  for (const issue of report.issues) {
    if (issue.code === SAVED_PULL_UNVERIFIED) continue; // Shown above the conclusion.
    const known = Object.hasOwn(messages, issue.code) ? messages[issue.code] : undefined;
    const detail = known ?? plain(issue.message);
    add(`${plain(issue.code)}${detail ? ` — ${detail}` : ""}`);
    if (known !== undefined) limitations.delete(known);
  }
  if (report.issues.length) limitations.delete(completionLimitations.diagnostic);
  if (report.source.omitted.length) limitations.delete(completionLimitations.source_omitted);
  if (!report.source.items.some((item) => item.role === "target"))
    limitations.delete(completionLimitations.missing_target);
  if (report.execution) limitations.delete(completionLimitations.projection_limited);
  if (report.result?.pending.length) limitations.delete(completionLimitations.pending_observation);
  if (report.result?.verdicts.some((v) => v.verdict === "unknown" || v.verdict === "insufficient"))
    limitations.delete(completionLimitations.judgment_unknown);
  for (const attempt of report.execution?.attempts ?? []) {
    if (attempt.failure) {
      const { code, httpStatus } = attempt.failure;
      add(
        `正式评价失败：${plain(code)}${httpStatus === undefined ? "" : `（HTTP ${httpStatus}）`}`,
      );
    }
    for (const issue of attempt.issues ?? []) {
      add(`结果校验：${plain(issue.code)} — ${plain(issue.message)}`);
    }
  }
  for (const text of limitations) lines.push(`- ${text}`);
  for (const [text, count] of diagnostics)
    lines.push(`- ${text}${count > 1 ? `（${count} 条记录）` : ""}`);
}

/** Render only the recorded report: no model call, scoring or repair suggestions. */
export function renderCodeEvaluation(report: CodeEvaluationReport): string {
  const lines: string[] = [];
  const sources = new Map(report.source.items.map((item) => [item.id, item]));
  const saved = report.issues.find(({ code }) => code === SAVED_PULL_UNVERIFIED);
  if (saved) lines.push(plain(saved.message), "");
  if (report.status === "cancelled")
    lines.push("本次评价已取消。以下如有结果，仅为取消前取得的部分内容。");
  else if (report.status === "failed") lines.push("本次评价未完成，不能据此判断代码没有问题。");
  const result = report.result;
  const allProblems = result?.problems ?? [];
  const byId = new Map(allProblems.map((problem) => [problem.id, problem]));
  const notes = new Map<string, string[]>();
  for (const summary of result?.summary ?? []) {
    if (summary.problemIds.length !== 1) continue;
    const problem = byId.get(summary.problemIds[0]!);
    if (
      !problem ||
      !summary.evidenceIds.length ||
      !summary.evidenceIds.every((id) => problem.evidenceIds.includes(id)) ||
      (summary.criterionIds.length && !summary.criterionIds.includes(problem.criterionId))
    )
      continue;
    const note = plain(summary.text).trim();
    if (!note || note === plain(problem.title)) continue;
    const previous = notes.get(problem.id);
    if (previous) previous.push(note);
    else notes.set(problem.id, [note]);
  }
  const comparison = report.source.comparisons.length > 0;
  const problems = comparison
    ? allProblems.filter(
        (item) => item.attribution === "introduced" || item.attribution === "amplified",
      )
    : allProblems;
  appendProblems(lines, comparison ? "本次变更的问题" : "发现", problems, sources, notes);
  if (result !== undefined && comparison && !problems.length)
    lines.push("在已检查的改动中，暂未确认这次变更新增或加重了问题。");
  const summaries = result?.summary.filter((summary) => summary.problemIds.length === 0) ?? [];
  if (summaries.length) {
    lines.push("", "## 评价结论", "");
    for (const summary of summaries) lines.push(plain(summary.text));
  } else if (result !== undefined && !comparison && !problems.length) {
    const hasConcerns = result.verdicts.some(
      (verdict) =>
        verdict.verdict === "weak" || verdict.verdict === "unmet" || verdict.verdict === "adequate",
    );
    lines.push(
      "## 评价结论",
      "",
      hasConcerns
        ? "逐项判断记录了不足，详见标准与要求对照。"
        : report.status === "completed"
          ? "在已检查范围内未记录具体问题。"
          : "本次检查未形成可核实的问题结论。",
    );
  }
  if (result !== undefined && result.verdicts.length > 0) {
    lines.push("", "## 标准与要求对照", "");
    const judgmentsByBasis = new Map<string, string[]>();
    const references = result.verdicts.map((verdict) =>
      evidenceSummary(verdict.evidenceIds, sources),
    );
    const commonReference = references.every((ref) => ref === references[0])
      ? references[0]
      : undefined;
    for (const [index, verdict] of result.verdicts.entries()) {
      const criterion = report.plan?.definition.criteria.find(
        (entry) => entry.id === verdict.criterionId,
      );
      const standard = CODE_STANDARDS.find((entry) => entry.id === verdict.criterionId);
      const label = standard?.title ?? criterion?.description ?? verdict.criterionId;
      const reference = commonReference ? undefined : references[index];
      const rationale = plain(verdict.rationale ?? "未提供判断说明。");
      const explained = allProblems.find(
        (p) =>
          p.criterionId === verdict.criterionId &&
          [p.condition, p.impact, p.rationale].some((text) => plain(text) === rationale),
      );
      const explanation = explained ? `见“${plain(explained.title)}”` : rationale;
      const basis = reference ? `${explanation}\n  引用资料：${reference}` : explanation;
      const judgment = `${plain(label).trim()}：${verdictLabels[verdict.verdict] ?? plain(verdict.verdict)}`;
      const judgments = judgmentsByBasis.get(basis);
      if (judgments) judgments.push(judgment);
      else judgmentsByBasis.set(basis, [judgment]);
    }
    for (const [basis, judgments] of judgmentsByBasis)
      lines.push(`- ${judgments.join("；")}`, `  依据说明：${basis}`);
    if (commonReference) lines.push(`引用资料：${commonReference}`);
  }
  if (result !== undefined && result.followUps.length > 0) {
    lines.push("", "## 意见核实与问题复查", "");
    for (const [index, observation] of result.followUps.entries()) {
      const original = report.source.items.find(
        (item) =>
          item.id === observation.reference ||
          (item.id.startsWith("previous:") &&
            item.text.includes(JSON.stringify(observation.reference))),
      );
      const label = original === undefined ? `待核实事项 ${index + 1}` : sourceName(original);
      lines.push(`- ${label}：${followUp[observation.outcome]}。${plain(observation.rationale)}`);
    }
  }
  if (result !== undefined && result.pending.length > 0) {
    for (const [kind, heading] of [
      ["author", "需要作者决定"],
      ["evidence", "待补查的证据"],
      ["coverage", "覆盖限制"],
      [undefined, "待核实事项"],
    ] as const) {
      const entries = result.pending.filter((pending) => pending.kind === kind);
      if (entries.length) lines.push("", `## ${heading}`, "");
      for (const pending of entries)
        lines.push(`- ${plain(pending.question)}：${plain(pending.reason)}`);
    }
  }
  if (comparison && problems.length !== allProblems.length) {
    lines.push("");
    appendProblems(
      lines,
      "尚未确认由本次变更新增或加重的问题",
      allProblems.filter(
        (item) => item.attribution !== "introduced" && item.attribution !== "amplified",
      ),
      sources,
      notes,
    );
  }
  lines.push("", "## 检查范围与限制", "");
  if (report.status === "partial")
    lines.push("本次评价存在未完成或无法判断的内容，不能视为完整检查。");
  appendScope(lines, report);
  appendReasons(lines, report);
  lines.push("- 本次未执行候选代码或测试；测试源码不等于测试通过。评价不构成修改或交付授权。");
  if (report.plan !== undefined) {
    lines.push("", "## 本次采用的标准", "");
    for (const criterion of report.plan.definition.criteria) {
      const source =
        criterion.source?.origin === "policy"
          ? "默认标准"
          : sources.get(criterion.source?.ref ?? "");
      lines.push(
        `- ${plain(criterion.description).trim()}（${typeof source === "string" ? source : source === undefined ? "明确要求" : sourceName(source)}）`,
      );
    }
    const exclusions = new Map<string, string[]>();
    for (const excluded of report.plan.excluded) {
      const title = CODE_STANDARDS.find((standard) => standard.id === excluded.id)?.title;
      const reason = plain(excluded.reason);
      const titles = exclusions.get(reason);
      if (titles) titles.push(title ?? plain(excluded.id));
      else exclusions.set(reason, [title ?? plain(excluded.id)]);
    }
    for (const [reason, titles] of exclusions)
      lines.push(`- 未检查${titles.join("、")}：${reason}`);
  }
  return `${lines.join("\n")}\n`;
}
