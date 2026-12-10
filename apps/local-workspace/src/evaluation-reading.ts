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

function coverage(report: CodeEvaluationReport, result: Result) {
  const words = identifiers(
    [
      ...result.pending.map((p) => `${p.question} ${p.reason}`),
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
  const unresolvedPaths = new Set<string>();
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
        unresolvedPaths.add(path);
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
      unresolvedPaths.add(path);
    } else if (!old.length && (deleted || (head.length && added === false))) {
      missing.add(`${name}（修改前）`);
      unresolvedPaths.add(path);
    } else if (old.length || head.length) {
      const expected = [...(added ? [] : [old]), ...(deleted ? [] : [head])];
      if (!expected.every((side) => side.some((item) => visibleSources.includes(item))))
        priorOmissions.add(name);
    } else {
      missing.add(name);
      unresolvedPaths.add(path);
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
        projection?.get(item.id) === "withheld" ||
        projection?.get(item.id) === "truncated") &&
      !visibleSources.some(
        (s) => s.path === item.path && s.side === item.side && s.version === item.version,
      ),
  );
  const named = incomplete.filter((item) => mentioned(item.path, words));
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
  return {
    text: limits.join(""),
    relevant: relevant.filter((path) => unresolvedPaths.has(path)),
  };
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
  const scope = coverage(report, result);
  const unknown = result.verdicts.filter(
    (v) => v.verdict === "unknown" || v.verdict === "insufficient",
  );
  const limited =
    report.status !== "completed" ||
    !!scope.text ||
    result.pending.length > 0 ||
    unknown.length > 0;
  const conclusion =
    limited || references.length
      ? "本次审查只形成了局部判断，结论限于已检查的材料。"
      : changes.length
        ? "已审材料中发现了具体问题。"
        : comparison
          ? "在已检查的改动中，未确认有本次新增或加重的问题。"
          : "已检查的材料中没有单独列出的具体问题。";
  const summary = [`结论：${stopped}${conclusion}`];
  if (stopped) summary[0] += "以下仅是停止前取得的观察。";
  let freshness = "";
  if (!report.source.consistent || report.issues.some((issue) => issue.code === "source_changed"))
    freshness = "来源已变化，结论只对应当时检查的版本。";
  else if (report.issues.some((issue) => issue.code === "verification_unavailable"))
    freshness = "未能确认当前版本是否仍与审查时一致。";

  const questions = new Set<string>();
  const locatedQuestions = new Set<string>();
  const authorQuestions = new Set<string>();
  const coverageQuestions = new Set<string>();
  const reviewedScope = new Set<string>();
  const remainingScope = new Set<string>();
  const observed = new Set<string>();
  const concerns = new Set<string>();
  const reported = new Set<string>();
  const used = new Set(
    result.problems.flatMap((p) =>
      [p.title, p.condition, p.impact, p.rationale].map((s) => s.trim()),
    ),
  );
  if (paragraphs) {
    for (const text of paragraphs.values()) if (text) used.add(text);
  }
  const pendingGroups = new Map<Set<string>, Map<string, Set<string>>>();
  for (const pending of result.pending) {
    const reason = pending.reason.trim();
    const question = pending.question.trim();
    used.add(reason);
    used.add(question);
    used.add(`${question} ${reason}`);
    used.add(`${question}\n${reason}`);
    // The scope line already names these files. Keep the question and any further premise.
    const reasonWords = identifiers(reason);
    const missing = scope.relevant.filter((path) => mentioned(path, reasonWords));
    const mentionsMissing = missing.length > 0;
    const [premise, ...rest] = reason.split(/(?<=[，；。])/);
    const aliases = new Set(missing.flatMap(namesOf));
    const shortened =
      mentionsMissing &&
      premise &&
      /^(?:缺少|缺失|未看到|未见|没有看到).+的(?:可见)?实现[，。]?$/.test(premise) &&
      [...identifiers(premise)].every((word) => aliases.has(word));
    // Historical reports without an owner stay with the reviewer unless they
    // explicitly address the author. Prefer the recorded kind whenever available.
    const author =
      /^(?:需要作者确认|作者决定|作者需确认|author decision|required author decision)\s*[：:]/i;
    const destination =
      pending.kind === "author" || (!pending.kind && (author.test(question) || author.test(reason)))
        ? authorQuestions
        : pending.kind === "coverage"
          ? coverageQuestions
          : shortened
            ? remainingScope
            : mentionsMissing
              ? locatedQuestions
              : questions;
    let grouped = pendingGroups.get(destination);
    if (!grouped) {
      grouped = new Map();
      pendingGroups.set(destination, grouped);
    }
    let reasons = grouped.get(question);
    if (!reasons) {
      reasons = new Set();
      grouped.set(question, reasons);
    }
    const retained = shortened ? rest.join("").trim() : reason;
    if (retained && retained !== question) reasons.add(retained);
  }
  for (const [destination, grouped] of pendingGroups)
    for (const [question, reasons] of grouped) destination.add([question, ...reasons].join(" "));
  for (const verdict of result.verdicts) {
    const reason = verdict.rationale?.trim();
    if (!reason || used.has(reason)) continue;
    const basis = evidenceKind(verdict.evidenceIds, sources);
    if (basis === "reference") {
      reported.add(reason);
      continue;
    }
    if (verdict.verdict === "unknown" || verdict.verdict === "insufficient") {
      // A shared source list is not proof of a shared doubt. Drop only the repeated
      // “files were not visible” clause, retaining the substantive uncertainty after it.
      const words = identifiers(reason);
      const missing = scope.relevant.filter((p) => mentioned(p, words));
      const alreadyNamed =
        missing.length > 0 &&
        result.pending.some((p) => {
          const premise = identifiers(p.reason);
          return (
            p.criterionId === verdict.criterionId &&
            missing.every((path) => mentioned(path, premise))
          );
        });
      if (!alreadyNamed) remainingScope.add(reason);
      else {
        for (const statement of reason.split(/[；;]/)) {
          if (/^(?:可见证据|已读材料|已审材料)/.test(statement) && basis === "material") {
            reviewedScope.add(statement);
            continue;
          }
          const [first, ...rest] = statement.split(/(?<=[，。])/);
          const aliases = new Set(missing.flatMap(namesOf));
          const scopeOnly = first
            ?.replace(/[\w@/-]+(?:\.[\w@/-]+)*/g, (word) => (aliases.has(word) ? "" : word))
            .replace(/[\s、]/g, "");
          if (
            scopeOnly &&
            /^(?:核心)?(?:的(?:最终|实际|可见)?(?:实现|内容))?(?:没有显示|未显示|未展示|不可见|没有看到)[。，]?$/.test(
              scopeOnly,
            )
          ) {
            if (rest.length) remainingScope.add(rest.join(""));
          } else remainingScope.add(statement);
        }
      }
    } else if (
      basis === "material" &&
      !result.problems.some(
        (p) =>
          p.criterionId === verdict.criterionId &&
          p.evidenceIds.some((id) => verdict.evidenceIds.includes(id)),
      )
    ) {
      if (["weak", "unmet", "worse"].includes(verdict.verdict)) concerns.add(reason);
      else {
        // “Adequate” often combines a concrete observation with a separately recorded open question.
        const statements = reason.split(/[；;]/);
        const pending = result.pending.filter((item) => item.criterionId === verdict.criterionId);
        for (const statement of statements) {
          const gap = /未看到|没有看到|无法确认|未能确认|仍未见/.test(statement);
          if (gap) {
            const caveat = statement.replace(/，属于有限不足[。.]?$/, "。").trim();
            if (!pending.some((p) => p.question.trim() === caveat || p.reason.trim() === caveat)) {
              remainingScope.add(caveat);
            }
          } else observed.add(statement.trim());
        }
      }
    } else continue;
    used.add(reason);
  }
  for (const s of result.summary) {
    const text = s.text.trim();
    if (used.has(text)) continue;
    const basis = evidenceKind(s.evidenceIds, sources);
    if (basis === "reference") reported.add(text);
    else if (!s.problemIds.length && basis === "material") observed.add(text);
  }

  // When no concrete path was recorded, the first open question explains the scope up front.
  const firstGap =
    !scope.text && limited
      ? (remainingScope.values().next().value ??
        locatedQuestions.values().next().value ??
        questions.values().next().value)
      : undefined;
  if (firstGap) {
    remainingScope.delete(firstGap);
    locatedQuestions.delete(firstGap);
    questions.delete(firstGap);
  }
  const inspected = [...reviewedScope].map((text) => `${text}。`).join("");
  summary.push(
    `审查范围：${inspected}${scope.text}${firstGap ? `审查方还需核实：${firstGap} ` : ""}${freshness}本次仅静态阅读，未运行代码或测试。`,
  );
  const details: string[] = [];
  const supplements = report.limitations.filter((line) => line.startsWith("补读记录："));
  if (supplements.length) details.push(section("正式评价后的补读范围", supplements));
  if (report.limitations.includes(pinnedSourceLimitation)) details.push(pinnedSourceLimitation);
  const saved = report.source.issues.find((issue) => issue.code === "saved_pull_unverified");
  if (saved) details.push(saved.message);
  const describe = (problem: CodeProblem) =>
    renderFinding(problem, sources, comparison, paragraphs?.get(problem.id) ?? undefined);
  if (changes.length)
    summary.push(section(comparison ? "本次改动的发现" : "审查发现", changes.map(describe)));
  else if (comparison && limited && !references.length && other.length)
    summary.push("在已检查的改动中，未确认有本次新增或加重的问题。");
  if (concerns.size) summary.push(section("已读材料反映的限制", concerns));
  if (!changes.length && !concerns.size && !firstGap && !other.length && observed.size) {
    const first = observed.values().next().value;
    if (first) {
      summary.push(`材料中可见：${first}`);
      observed.delete(first);
    }
  }
  details.push(section("审查方需补读并核实", [...locatedQuestions, ...questions]));
  details.push(section("需要作者决定的事项", authorQuestions));
  details.push(section("本次未覆盖的范围", coverageQuestions));
  details.push(section("其他问题（与本次改动的关系见归因）", other.map(describe)));
  details.push(section("有待独立核实的发现", references.map(describe)));
  details.push(section("材料中可见（不代表测试已通过）", observed));
  details.push(section("引用了意见或要求，尚待独立核实", reported));
  details.push(section("尚未覆盖，需补审", remainingScope));
  details.push(
    section(
      "既有意见的复查结果",
      result.followUps.map((item) => {
        const source = sources.get(item.reference);
        const reason = item.rationale.trim();
        const shown =
          summary.some((text) => text.includes(reason)) ||
          details.some((text) => text.includes(reason));
        return `${source?.path ?? item.reference}：${followUp[item.outcome]}。${shown ? "" : reason}`;
      }),
    ),
  );
  return { summary: summary.join("\n\n"), details: details.filter(Boolean).join("\n\n") };
}
