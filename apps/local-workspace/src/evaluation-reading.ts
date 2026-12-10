import type { CodeEvaluationReport, CodeProblem } from "@lorelum/judge-protocol";
import { authorAction } from "./reading-author-actions.js";
import { renderFinding } from "./reading-finding.js";
import {
  type ChangeCoverage,
  changeCoverage,
  concreteMaterialGaps,
  identifiers,
  mentioned,
  staticReviewFooter,
} from "./reading-material-gaps.js";
import { verdictConcern } from "./reading-verdict-concern.js";
import {
  hasEvaluationMismatch,
  invalidEvaluationMessage,
  pinnedSourceLimitation,
} from "./review-validity.js";

type Result = NonNullable<CodeEvaluationReport["result"]>;
const severity = { high: 0, medium: 1, low: 2 } as const;
const followUp = {
  supported: "已有依据支持这条意见",
  conditional: "这条意见在一定条件下成立",
  unsupported: "现有材料不支持这条意见",
  unresolved: "这条意见仍无法确认",
  resolved: "复查时已不再出现原问题",
  persists: "复查时原问题仍存在",
} as const;

type Sources = ReadonlyMap<string, CodeEvaluationReport["source"]["items"][number]>;

// A result cites sources for the whole statement, not for each clause. Even a real code
// citation cannot establish which part of a mixed statement came from a PR comment.
function evidenceKind(ids: readonly string[], sources: Sources) {
  if (!ids.length) return;
  let kind: "material" | "reference" = "material";
  for (const id of ids) {
    const source = sources.get(id);
    if (!source) return;
    if (source.role === "opinion" || source.role === "requirement") kind = "reference";
  }
  return kind;
}

function section(title: string, lines: Iterable<string>): string {
  const entries = [...lines].filter(Boolean);
  return entries.length ? `${title}\n${entries.map((line) => `• ${line}`).join("\n")}` : "";
}

// A paragraph can supplement one finding; it cannot replace its locations, attribution
// or rationale. With competing links or a different basis, leave it in the audit.
function findingParagraphs(result: Result, sources: Sources) {
  if (!result.problems.length || !result.summary.length) return;
  const problems = new Map(result.problems.map((problem) => [problem.id, problem]));
  const paragraphs = new Map<string, string | null>();
  for (const entry of result.summary) {
    const text = entry.text.trim();
    for (const id of entry.problemIds) {
      const previous = paragraphs.get(id);
      const problem = problems.get(id);
      const sameFinding =
        entry.problemIds.length === 1 &&
        (previous === undefined || previous === text) &&
        problem &&
        evidenceKind(entry.evidenceIds, sources) === "material" &&
        entry.evidenceIds.every((source) => problem.evidenceIds.includes(source));
      paragraphs.set(id, sameFinding ? text : null);
    }
  }
  return paragraphs;
}

type Pending = Result["pending"][number];
const unresolved = (v: Result["verdicts"][number]) =>
  v.verdict === "unknown" || v.verdict === "insufficient";

// A platform experiment and an unread test file are different next actions.
function runtimeGap(p: Pending): boolean {
  if (p.kind !== "coverage" || p.read) return false;
  const text = `${p.question}\n${p.reason}`;
  if (/未(?:读|展示|提供)|未取得|\b(?:unread|not (?:shown|read|provided))\b/i.test(text))
    return false;
  return /实测|运行时覆盖|未(?:运行|执行|验证)|(?:测试|验证)(?:尚未|未|没有)覆盖|(?:需要|需在|尚未在).{0,24}(?:运行|复现|验证)|\b(?:runtime validation|not (?:run|exercised|tested)|untested|reproduc(?:e|tion))\b/i.test(
    text,
  );
}

// A missing file is not a blocker. For historical records without a mandatory
// criterion, require the reviewer to have recorded both a premise and a consequence.
function decisionGap(p: Pending, report: CodeEvaluationReport, sources: Sources) {
  if (p.kind !== "evidence" || evidenceKind(p.evidenceIds, sources) !== "material") return false;
  if (report.plan?.definition.criteria.some((c) => c.id === p.criterionId && c.mandatory))
    return true;
  const conditional = /如果|若|一旦|当.+时|\b(?:if|unless|when)\b/i;
  const harm =
    /(?:可能|会|将|导致).{0,32}(?:失败|报错|失效|丢失|不可用|泄露|泄漏|损坏|耗尽)|\b(?:lose|fail|corrupt|reject|exhaust)(?:s|ed)?\b/i;
  const negated = /不(?:会|至于|可能)|不会导致|\b(?:never|not|without)\b/i;
  return p.reason
    .split(/[；;。！？]|(?<=[.!?])\s+/)
    .some(
      (alternative) =>
        conditional.test(alternative) &&
        alternative.split(/[，,]/).some((clause) => harm.test(clause) && !negated.test(clause)),
    );
}

// Only abbreviate known revisions, never an arbitrary digest, evidence ID, path or symbol.
function authorRevisions(report: CodeEvaluationReport, text: string) {
  const revisions = report.source.comparisons
    .flatMap((c) => [c.base, c.mergeBase, c.head])
    .filter((value): value is string => !!value && /^[a-f\d]{40}$/i.test(value));
  if (!revisions.length) return text;
  const ids = new Set(report.source.items.flatMap((s) => [s.id, s.path]));
  return text.replace(/(?<![\w/.:=-])[a-f\d]{40}(?![\w/.-])/gi, (hash) => {
    if (!revisions.includes(hash) || ids.has(hash)) return hash;
    let length = 8;
    while (revisions.some((r) => r !== hash && r.startsWith(hash.slice(0, length)))) length++;
    return hash.slice(0, length);
  });
}

// Historical verdicts sometimes restate the structured question before giving
// their independent uncertainty. Remove only the restated question clause.
function checkText(
  reason: string,
  pending: Pending[],
  scopeNotes: Set<string>,
  focusPaths: string[],
) {
  if (!pending.length && !focusPaths.length) return reason;
  return reason
    .split(/(?<=[，；。])/)
    .filter((part) => {
      if (
        /(?:第\s*\d+\s*行|:\d+|\blines?\s+\d+).*(?:未显示|未展示|未覆盖|not shown|not visible)/i.test(
          part,
        ) &&
        focusPaths.some((path) => mentioned(path, identifiers(part)))
      ) {
        scopeNotes.add(part.trim().replace(/[，；。]$/, "") + "。");
        return false;
      }
      const clause = part.trim().replace(/(?:也|仍)?未(?:显示|展示|覆盖|核实)[，；。]?$/, "");
      if (clause === part.trim()) return true;
      const question = /^(.+?(?:是否|能否)(?:把|将)?)(.+)$/.exec(clause);
      if (!question) return true;
      const subject = question[1]!;
      const predicate = question[2]!.trim();
      return !pending.some((p) => {
        const beginning = p.question.indexOf(subject);
        if (beginning < 0) return false;
        const remainder = p.question.slice(beginning + subject.length).split(/[，；。？]/, 1)[0]!;
        return remainder.includes(predicate);
      });
    })
    .join("")
    .trim();
}

/** Reader text for the stored report, independent of the formal renderer and of live session state. */
export function readEvaluation(
  report: CodeEvaluationReport,
  coverage?: ChangeCoverage | string,
): { summary: string; details: string } {
  const result = report.result;
  const stopped =
    report.status === "cancelled"
      ? "评价已取消。"
      : report.status === "failed"
        ? report.issues.some((issue) => issue.code === "timeout")
          ? "评价超时。"
          : "评价未完成。"
        : "";
  if (!result)
    return { summary: `${stopped}没有形成评价结果，不能据此判断代码有没有问题。`, details: "" };
  if (hasEvaluationMismatch(report)) return { summary: invalidEvaluationMessage, details: "" };

  const comparison = report.source.comparisons.length > 0;
  const sources = new Map(report.source.items.map((item) => [item.id, item]));
  const changes: CodeProblem[] = [];
  const other: CodeProblem[] = [];
  const references: CodeProblem[] = [];
  const paragraphs = stopped ? undefined : findingParagraphs(result, sources);
  for (const problem of [...result.problems].sort(
    (a, b) => severity[a.severity] - severity[b.severity],
  )) {
    if (evidenceKind(problem.evidenceIds, sources) === "reference") {
      references.push(problem);
      continue;
    }
    const primary =
      !comparison || problem.attribution === "introduced" || problem.attribution === "amplified";
    (primary ? changes : other).push(problem);
  }
  const recovery = report.evidenceRecovery;
  const observation = recovery?.observation;
  // Pair the supplemental reading with its question. An excerpt alone leaves
  // the question open; neither reading changes the formal result.
  const recovered = observation && result.pending.find((p) => p.id === recovery?.pendingId);
  const pending = result.pending.filter((p) => p !== recovered);
  const scope = concreteMaterialGaps(report);
  const priorities = new Map<string, Set<string>>();
  const review = new Map<string, Set<string>>();
  const author = new Map<string, Set<string>>();
  const runtime = new Map<string, Set<string>>();
  const contract = new Map<string, Set<string>>();
  const deferred = new Set<string>();
  const used = new Set(
    result.problems.flatMap((p) =>
      [p.title, p.condition, p.impact, p.rationale].map((s) => s.trim()),
    ),
  );
  for (const p of result.pending) {
    const q = p.question.trim();
    const why = p.reason.trim();
    for (const text of [q, why, `${q} ${why}`, `${q}\n${why}`]) used.add(text);
    if (p === recovered) continue;
    const authorDecision =
      p.kind === "author" ||
      (!p.kind &&
        /^(?:需要作者确认|作者决定|作者需确认|author decision|required author decision)\s*[：:]/im.test(
          `${q}\n${why}`,
        ));
    const action = authorDecision && !stopped ? authorAction(p, changes, sources) : undefined;
    if (action?.kind === "contract") {
      const actions = contract.get(action.problemId) ?? new Set<string>();
      actions.add(action.action);
      contract.set(action.problemId, actions);
      continue;
    }
    if (action?.kind === "scope") {
      deferred.add(action.action);
      continue;
    }
    const group = authorDecision
      ? author
      : runtimeGap(p)
        ? runtime
        : decisionGap(p, report, sources)
          ? priorities
          : review;
    const reasons = group.get(q) ?? new Set<string>();
    if (why && why !== q) reasons.add(why);
    if (p.read) {
      const { path, side, startLine, endLine } = p.read;
      reasons.add(
        `补查 ${path}:${startLine}–${endLine}（${side === "old" ? "修改前" : "修改后"}）。`,
      );
    }
    group.set(q, reasons);
  }
  const entries = (group: Map<string, Set<string>>) =>
    Array.from(group, ([question, reasons]) => [question, ...reasons].join(" "));
  const checks = entries(review);
  const concerns = new Set<string>();
  const observations = new Set<string>();
  const reported = new Set<string>();
  const scopeNotes = new Set<string>();
  const focusPaths = pending
    .filter((p) => priorities.has(p.question.trim()))
    .flatMap((p) =>
      p.evidenceIds.map((id) => sources.get(id)?.path).filter((path): path is string => !!path),
    );
  for (const v of result.verdicts) {
    const reason = v.rationale?.trim();
    if (!reason || used.has(reason)) continue;
    const basis = evidenceKind(v.evidenceIds, sources);
    if (basis === "reference") {
      reported.add(reason);
    } else if (unresolved(v)) {
      const check = checkText(
        reason,
        pending.filter((p) => p.criterionId === v.criterionId),
        scopeNotes,
        focusPaths,
      );
      if (check && !used.has(check)) checks.push(check);
    } else if (basis === "material") {
      const refersToFinding =
        /(?:见|参见).{0,8}(?:问题项|上述问题|对应问题|该发现)|\bsee (?:the )?(?:finding|issue)\b/i.test(
          reason,
        );
      if (
        refersToFinding &&
        result.problems.some(
          (p) =>
            p.criterionId === v.criterionId &&
            v.evidenceIds.every((id) => p.evidenceIds.includes(id)),
        )
      )
        continue;
      if (v.verdict === "weak" || v.verdict === "unmet" || v.verdict === "worse") {
        concerns.add(reason);
      } else {
        const concern = verdictConcern(reason);
        if (concern) {
          concerns.add(concern);
        } else {
          const statedQuestions = reason
            .split(/[；;]/)
            .filter((clause) =>
              /[?？]|(?:未看到|未确认|无法确认).{0,80}(?:是否|能否)|\b(?:unknown|unclear) whether\b/i.test(
                clause,
              ),
            );
          if (statedQuestions.length) {
            for (const clause of statedQuestions)
              if (!used.has(clause.trim())) checks.push(clause.trim());
          } else observations.add(reason);
        }
      }
    }
    used.add(reason);
  }
  for (const s of result.summary) {
    const text = s.text.trim();
    if (s.problemIds.length || used.has(text)) continue;
    const basis = evidenceKind(s.evidenceIds, sources);
    if (basis === "reference") reported.add(text);
    else if (basis === "material") observations.add(text);
  }

  const remaining = changes.filter((p) => !contract.has(p.id));
  const major = remaining.filter((p) => p.severity !== "low");
  const minor = remaining.filter((p) => p.severity === "low");
  const high = changes.some((p) => p.severity === "high");
  const limited =
    report.status !== "completed" || !!scope || pending.length || result.verdicts.some(unresolved);
  let decision: string;
  if (stopped) decision = `${stopped}以下仅是停止前取得的观察。`;
  else if (comparison && priorities.size) decision = "暂不建议合并，先核实下列风险。";
  else if (comparison && high) decision = "暂不建议合并，先处理已定位的高优先级问题。";
  else if (comparison && contract.size) {
    const steps = ["确认契约并对齐实现与测试"];
    if (checks.length) steps.push("核实尚缺的依据");
    if (runtime.size) steps.push("补做运行验证");
    decision = `建议先${steps.join("，")}，再合并。`;
  } else if (priorities.size || checks.length) decision = "建议补审后再作判断。";
  else if (comparison && runtime.size) decision = "建议先验证下列运行条件，再决定是否合并。";
  else if (changes.length)
    decision = major.length ? "建议先处理以下问题。" : "已定位的问题优先级较低。";
  else if (limited || references.length) decision = "结论限于已检查的材料。";
  else if (comparison) decision = "在已检查的改动中，未确认有本次新增或加重的问题。";
  else decision = "已检查的材料中没有单独列出的具体问题。";
  const summary = [`审查结论：${decision}`];
  if (
    !priorities.size &&
    !changes.length &&
    comparison &&
    other.length &&
    limited &&
    !references.length
  )
    summary.push("在已检查的改动中，未确认有本次新增或加重的问题。");
  if (priorities.size) summary.push(section("优先核实", entries(priorities)));
  let quoteLine: string | undefined;
  if (observation && recovered && recovery) {
    const { path, side, version } = recovery.item;
    summary.push(
      `已补读｜${recovered.question}\n${observation.interpretation}\n${path}:${observation.startLine}–${observation.endLine}（${side === "old" ? "修改前" : "修改后"}，${version}）`,
    );
    quoteLine = observation.quote;
    summary.push(quoteLine);
  }
  const describe = (p: CodeProblem) =>
    renderFinding(p, sources, comparison, paragraphs?.get(p.id) ?? undefined);
  const details: string[] = [];
  if (!priorities.size && !major.length && !contract.size && !concerns.size && checks.length)
    summary.push(`审查方还需核实：${checks.shift()}`);
  if (contract.size) {
    const findings = changes.flatMap((p) => {
      const actions = contract.get(p.id);
      return actions ? [[describe(p), ...actions].join("\n")] : [];
    });
    summary.push(section("需要确认或修复", findings));
  }
  if (major.length) summary.push(section("建议处理", major.map(describe)));
  if (runtime.size) summary.push(section("需要运行验证", entries(runtime)));
  if (concerns.size) summary.push(section("需要关注", concerns));
  if (minor.length) {
    const compact = !!(major.length || priorities.size || concerns.size);
    summary.push(
      section(
        "低优先级",
        minor.map((problem) =>
          renderFinding(
            problem,
            sources,
            comparison,
            paragraphs?.get(problem.id) ?? undefined,
            compact,
          ),
        ),
      ),
    );
  }
  if (
    !changes.length &&
    !priorities.size &&
    !pending.length &&
    !concerns.size &&
    !other.length &&
    !result.verdicts.some(unresolved)
  ) {
    const first = observations.values().next().value;
    if (first) summary.push(`材料中可见：${first}`);
  }
  let freshness = "";
  if (!report.source.consistent || report.issues.some((issue) => issue.code === "source_changed"))
    freshness = "来源已变化，结论只对应当时检查的版本。";
  else if (report.issues.some((issue) => issue.code === "verification_unavailable"))
    freshness = "未能确认当前版本是否仍与审查时一致。";
  const scopeLine = `${[...scopeNotes].join("")}${scope}${freshness}`;
  if (scopeLine) {
    if (priorities.size && (scope || scopeNotes.size)) summary.splice(2, 0, scopeLine);
    else summary.push(scopeLine);
  }
  details.push(section("还需核实", checks));
  details.push(section("需要作者决定的事项", entries(author)));
  details.push(section("范围建议", deferred));
  details.push(section("其他问题（与本次改动的关系见归因）", other.map(describe)));
  details.push(section("有待独立核实的发现", references.map(describe)));
  details.push(section("引用了意见或要求，尚待独立核实", reported));
  const supplements = report.limitations
    .filter((line) => line.startsWith("补读记录："))
    .flatMap((line) => {
      const parent = result.pending.find((p) => line.startsWith(`补读记录：${p.question} — `));
      if (!parent) return [line];
      if (parent === recovered) return [];
      return [line.slice(`补读记录：${parent.question} — `.length)];
    });
  if (supplements.length) details.push(section("正式评价后的补读范围", supplements));
  if (report.limitations.includes(pinnedSourceLimitation)) details.push(pinnedSourceLimitation);
  const saved = report.source.issues.find((issue) => issue.code === "saved_pull_unverified");
  if (saved) details.push(saved.message);
  details.push(
    section(
      "既有意见的复查结果",
      result.followUps.map((item) => {
        const reason = item.rationale.trim();
        const shown = [...summary, ...details].some((s) => s.includes(reason));
        return `${sources.get(item.reference)?.path ?? item.reference}：${followUp[item.outcome]}。${shown ? "" : reason}`;
      }),
    ),
  );
  const footer = staticReviewFooter(coverage ?? changeCoverage(report));
  (details.some(Boolean) ? details : summary).push(footer);
  return {
    summary: summary
      .map((line) => (line === quoteLine ? line : authorRevisions(report, line)))
      .join("\n\n"),
    details: authorRevisions(report, details.filter(Boolean).join("\n\n")),
  };
}
