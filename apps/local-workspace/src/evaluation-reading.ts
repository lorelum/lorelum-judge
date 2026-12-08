import type { CodeEvaluationReport, CodeProblem } from "@lorelum/judge-protocol";
import { renderFinding } from "./reading-finding.js";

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

function coverage(report: CodeEvaluationReport, result: Result) {
  const words = identifiers(
    [
      ...result.pending.map((item) => `${item.question} ${item.reason}`),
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
  const names = relevant.length ? relevant : omitted.slice(0, 1);
  if (names.length) {
    const labels = names.map((path) => {
      const name = names.some((other) => other !== path && leaf(other) === leaf(path))
        ? path
        : leaf(path);
      if (!comparison) return name;
      const versions = report.source.items.filter(
        (item) => item.path === path && item.role === "target",
      );
      const hasOld = versions.some(
        (s) =>
          s.side === "old" && (s.version === comparison.base || s.version === comparison.mergeBase),
      );
      const hasNew = versions.some((s) => s.side === "new" && s.version === comparison.head);
      if (
        !hasNew &&
        (comparison.addedPaths?.includes(path) ||
          (hasOld && !comparison.deletedPaths?.includes(path)))
      )
        return `${name}（修改后）`;
      if (
        !hasOld &&
        (comparison.deletedPaths?.includes(path) ||
          (hasNew && !comparison.addedPaths?.includes(path)))
      )
        return `${name}（修改前）`;
      return name;
    });
    limits.push(`未取得的材料包括 ${labels.join("、")}。`);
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
        projection?.get(item.id) === "truncated"),
  );
  const named = incomplete.filter((item) => mentioned(item.path, words));
  const partial = named.length ? named : names.length ? [] : incomplete.slice(0, 1);
  if (partial.length) {
    const labels = new Set(
      partial.map(
        (item) =>
          `${item.path}${item.side === "old" ? "（修改前）" : item.side === "new" ? "（修改后）" : ""}`,
      ),
    );
    limits.push(`未看到完整内容：${[...labels].join("、")}。`);
  }
  return { text: limits.join(""), relevant };
}

function section(title: string, lines: Iterable<string>): string {
  const entries = [...new Set(lines)].filter(Boolean);
  return entries.length ? `${title}\n${entries.map((line) => `• ${line}`).join("\n")}` : "";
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

  const comparison = report.source.comparisons.length > 0;
  const sources = new Map(report.source.items.map((item) => [item.id, item]));
  const changes: CodeProblem[] = [];
  const other: CodeProblem[] = [];
  for (const problem of [...result.problems].sort(
    (a, b) => severity[a.severity] - severity[b.severity],
  )) {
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
  const conclusion = limited
    ? comparison
      ? "本次审查的证据不足以建议批准这项改动。"
      : "现有证据不足以对整个评价目标下结论。"
    : changes.length
      ? "已审材料中有具体问题，处理建议如下。"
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
  const reviewedScope = new Set<string>();
  const remainingScope = new Set<string>();
  const observed = new Set<string>();
  const concerns = new Set<string>();
  const used = new Set(
    result.problems.flatMap((p) =>
      [p.title, p.condition, p.impact, p.rationale].map((s) => s.trim()),
    ),
  );
  for (const pending of result.pending) {
    const reason = pending.reason.trim();
    const question = pending.question.trim();
    used.add(reason);
    used.add(question);
    // The scope line already names these files. Keep the question and any further premise.
    const reasonWords = identifiers(reason);
    const missing = scope.relevant.filter((path) => mentioned(path, reasonWords));
    const mentionsMissing = missing.length > 0;
    const [premise, ...rest] = reason.split(/(?<=[，；。])/);
    const aliases = new Set(missing.flatMap(namesOf));
    if (
      mentionsMissing &&
      premise &&
      /^(?:缺少|缺失|未看到|未见|没有看到).+的(?:可见)?实现[，。]?$/.test(premise) &&
      [...identifiers(premise)].every((word) => aliases.has(word))
    ) {
      remainingScope.add([question, rest.join("").trim()].filter(Boolean).join(" "));
    } else {
      (mentionsMissing ? locatedQuestions : questions).add(
        [...new Set([question, reason])].filter(Boolean).join(" "),
      );
    }
  }
  const attributed = new Set(result.problems.map((p) => p.criterionId));
  for (const verdict of result.verdicts) {
    const reason = verdict.rationale?.trim();
    if (!reason || used.has(reason)) continue;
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
          if (
            /^(?:可见证据|已读材料|已审材料)/.test(statement) &&
            verdict.evidenceIds.some((id) => sources.has(id))
          ) {
            reviewedScope.add(statement);
            continue;
          }
          const [first, ...rest] = statement.split(/(?<=[，。])/);
          if (
            first &&
            /(?:没有显示|未显示|未展示|不可见|没有看到)[。，]?$/.test(first) &&
            missing.every((path) => mentioned(path, identifiers(first)))
          ) {
            if (rest.length) remainingScope.add(rest.join(""));
          } else remainingScope.add(statement);
        }
      }
    } else if (
      !attributed.has(verdict.criterionId) &&
      verdict.evidenceIds.some((id) => sources.has(id))
    ) {
      if (["weak", "unmet", "worse"].includes(verdict.verdict)) concerns.add(reason);
      else {
        // “Adequate” often combines a concrete observation with a separately recorded open question.
        const statements = reason.split(/[；;]/);
        const pending = result.pending.some((item) => item.criterionId === verdict.criterionId);
        for (const statement of statements) {
          const gap = /未看到|没有看到|无法确认|未能确认|仍未见/.test(statement);
          if (gap && pending) {
            // A rubric label isn't an extra concern. If there are technical identifiers,
            // check the corresponding question before repeating a known scope limitation.
            const words = statement.toLowerCase().match(/[a-z][a-z0-9-]+/g);
            const answeredInQueue =
              words?.length &&
              result.pending.some(
                (item) =>
                  item.criterionId === verdict.criterionId &&
                  words.every((word) =>
                    `${item.question} ${item.reason}`.toLowerCase().includes(word),
                  ),
              );
            if (!answeredInQueue)
              remainingScope.add(statement.replace(/，属于有限不足[。.]?$/, "。").trim());
          } else observed.add(statement.trim());
        }
      }
    }
    used.add(reason);
  }
  for (const s of result.summary) {
    const text = s.text.trim();
    if (
      !s.problemIds.length &&
      !s.criterionIds.some((id) => attributed.has(id)) &&
      s.evidenceIds.some((id) => sources.has(id)) &&
      !used.has(text)
    )
      observed.add(text);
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
  if (changes.length)
    summary.push(
      section(
        comparison ? "本次改动的处理建议" : "发现与处理建议",
        changes.map((p) => renderFinding(p, sources, comparison)),
      ),
    );
  else if (comparison && limited && other.length)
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
  details.push(
    section(
      "其他问题（与本次改动的关系见归因）",
      other.map((p) => renderFinding(p, sources, comparison)),
    ),
  );
  details.push(section("材料中可见（不代表测试已通过）", observed));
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
        return `${source ? `${source.path}：` : ""}${followUp[item.outcome]}。${shown ? "" : reason}`;
      }),
    ),
  );
  return { summary: summary.join("\n\n"), details: details.filter(Boolean).join("\n\n") };
}
