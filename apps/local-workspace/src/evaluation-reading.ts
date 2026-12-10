import type { CodeEvaluationReport, CodeProblem } from "@lorelum/judge-protocol";
import { renderFinding } from "./reading-finding.js";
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

const leaf = (path: string) => path.split(/[/\\]/).at(-1) || path;

function namesOf(path: string): string[] {
  const file = leaf(path);
  return [path, file, file.replace(/\.[^.]+$/, "")];
}

function mentioned(path: string, words: ReadonlySet<string>): boolean {
  // Strip one extension only: a mention of “reader” does not identify reader.test.ts.
  return namesOf(path).some((name) => words.has(name));
}

function identifiers(text: string): Set<string> {
  return new Set(text.match(/[\w@/-]+(?:\.[\w@/-]+)*/g) ?? []);
}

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

function coverage(report: CodeEvaluationReport, result: Result, pending: Result["pending"]) {
  const words = identifiers(
    [
      ...pending.map((p) => `${p.read?.path ?? ""} ${p.question} ${p.reason}`),
      ...result.verdicts
        .filter((v) => v.verdict === "unknown" || v.verdict === "insufficient")
        .map((v) => v.rationale),
    ].join(" "),
  );
  const omitted = [...new Set(report.source.omitted)];
  const relevant = omitted.filter((path) => mentioned(path, words));
  const limits: string[] = [];
  const comparison =
    report.source.comparisons.length === 1 ? report.source.comparisons[0] : undefined;
  // Preparation may recover a revision as context after its original target read failed.
  // Collection is not the same as showing the complete file to the reviewer.
  const rendered = new Set<string>();
  for (const attempt of report.execution?.attempts ?? []) {
    if (attempt.status !== "completed" && attempt.status !== "partial") continue;
    for (const item of attempt.evidenceBundle?.items ?? []) {
      if (item.status === "present" && item.render?.state === "rendered") rendered.add(item.id);
    }
  }
  const visibleSources = report.source.items.filter((s) => {
    if ((s.role !== "target" && s.role !== "context") || !s.complete || !rendered.has(s.id))
      return false;
    const restriction = report.execution?.shownLines?.[s.id];
    if (!restriction || !s.endLine) return true;
    const lines = new Set(restriction);
    for (let line = s.startLine; line <= s.endLine; line++) if (!lines.has(line)) return false;
    return true;
  });
  const missing = new Set<string>();
  const priorOmissions = new Set<string>();
  const names = relevant.length ? relevant : omitted;
  for (const path of names) {
    // With no named question, give one concrete gap, searching past recovered revisions.
    if (!relevant.length && missing.size) break;
    const name = relevant.some((other) => other !== path && leaf(other) === leaf(path))
      ? path
      : leaf(path);
    const versions = report.source.items.filter(
      (item) => item.path === path && (item.role === "target" || item.role === "context"),
    );
    if (!comparison) {
      if (!versions.length) {
        missing.add(name);
      } else if (!versions.some((item) => visibleSources.includes(item))) priorOmissions.add(name);
      continue;
    }
    const old = versions.filter(
      (s) =>
        s.side === "old" && (s.version === comparison.base || s.version === comparison.mergeBase),
    );
    const head = versions.filter((s) => s.side === "new" && s.version === comparison.head);
    const added = comparison.addedPaths?.includes(path);
    const deleted = comparison.deletedPaths?.includes(path);
    if (!head.length && (added || (old.length && deleted === false))) {
      missing.add(`${name}（修改后）`);
    } else if (!old.length && (deleted || (head.length && added === false))) {
      missing.add(`${name}（修改前）`);
    } else if (old.length || head.length) {
      const expected = [...(added ? [] : [old]), ...(deleted ? [] : [head])];
      if (!expected.every((side) => side.some((item) => visibleSources.includes(item))))
        priorOmissions.add(name);
    } else {
      missing.add(name);
    }
  }
  if (missing.size) limits.push(`未取得的材料包括 ${[...missing].join("、")}。`);
  if (priorOmissions.size && (relevant.length || !missing.size)) {
    const historical = relevant.length
      ? [...priorOmissions].join("、")
      : priorOmissions.values().next().value;
    limits.push(`采集时曾未取得 ${historical}，不能仅据此判断最终覆盖范围。`);
  }

  // A file withheld on one attempt may have been read on another.
  const attempts = report.execution?.attempts;
  const projection =
    attempts?.length === 1
      ? new Map(attempts[0].evidenceBundle?.items.map((item) => [item.id, item.render?.state]))
      : undefined;
  const incomplete = report.source.items.filter(
    (item) =>
      item.role === "target" &&
      (!item.complete ||
        (report.execution?.shownLines?.[item.id]?.length ?? Infinity) <
          item.endLine - item.startLine + 1 ||
        projection?.get(item.id) === "withheld" ||
        projection?.get(item.id) === "truncated") &&
      !visibleSources.some(
        (s) => s.path === item.path && s.side === item.side && s.version === item.version,
      ),
  );
  const cited = new Set(pending.flatMap((p) => p.evidenceIds));
  const named = incomplete.filter((item) => cited.has(item.id) || mentioned(item.path, words));
  const partial = named.length ? named : limits.length ? [] : incomplete.slice(0, 1);
  if (partial.length) {
    const labels = new Set(
      partial.map(
        (item) =>
          `${item.path}${item.side === "old" ? "（修改前）" : item.side === "new" ? "（修改后）" : ""}`,
      ),
    );
    limits.push(`未看到完整内容：${[...labels].join("、")}。`);
  }
  return limits.join("");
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
export function readEvaluation(report: CodeEvaluationReport): { summary: string; details: string } {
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
  const scope = coverage(report, result, pending);
  const priorities = new Map<string, Set<string>>();
  const review = new Map<string, Set<string>>();
  const author = new Map<string, Set<string>>();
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
    const group = authorDecision ? author : decisionGap(p, report, sources) ? priorities : review;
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
        // An adequate verdict may explicitly qualify a positive observation. Keep the
        // recorded trade-off together with its uncertainty; never infer a defect from it.
        const contrast = /[；;，,。]\s*(?:但(?:是)?|然而|不过|\bbut\b|\bhowever\b)[，,]?\s*/i.exec(
          reason,
        );
        if (contrast) {
          concerns.add(reason.slice(contrast.index + contrast[0].length));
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

  const major = changes.filter((p) => p.severity !== "low");
  const minor = changes.filter((p) => p.severity === "low");
  const high = major.some((p) => p.severity === "high");
  const limited =
    report.status !== "completed" || !!scope || pending.length || result.verdicts.some(unresolved);
  let decision: string;
  if (stopped) decision = `${stopped}以下仅是停止前取得的观察。`;
  else if (comparison && priorities.size) decision = "暂不建议合并，先核实下列风险。";
  else if (comparison && high) decision = "暂不建议合并，先处理已定位的高优先级问题。";
  else if (priorities.size || checks.length) decision = "建议补审后再作判断。";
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
  if (!priorities.size && !major.length && !concerns.size && checks.length)
    summary.push(`审查方还需核实：${checks.shift()}`);
  if (major.length) summary.push(section("建议处理", major.map(describe)));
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
  const scopeLine = `${[...scopeNotes].join("")}${scope}${freshness}本次仅静态阅读，未运行代码或测试。`;
  if (priorities.size && (scope || scopeNotes.size)) summary.splice(2, 0, scopeLine);
  else summary.push(scopeLine);
  details.push(section("还需核实", checks));
  details.push(section("需要作者决定的事项", entries(author)));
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
  return {
    summary: summary
      .map((line) => (line === quoteLine ? line : authorRevisions(report, line)))
      .join("\n\n"),
    details: authorRevisions(report, details.filter(Boolean).join("\n\n")),
  };
}
