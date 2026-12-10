import type { CodeProblem, CodeSourceItem, PendingObservation } from "@lorelum/judge-protocol";
import { questionsPremise } from "./reading-observation-brief.js";

type AuthorAction =
  | { kind: "contract"; problemId: string; action: string }
  | { kind: "scope"; action: string };

const contract = /契约|规范|约定|\b(?:contract|spec(?:ification)?|design)s?\b/i;
const implementation =
  /实现|代码|测试|现有行为|当前行为|\b(?:implementation|code|tests?|current behavio[u]?r)\b/i;
const editSymbol =
  /(?:修(?:改|正|复)?|调整|改动|\b(?:fix|change|update)\b)\s*(?:`[a-zA-Z_$][\w$.]*`|[a-z][a-z\d]*[A-Z_.][\w$.]*)/;
const alternatives = /还是|抑或|或者|\b(?:or|versus|vs\.?)\b/i;

function choosesContract(text: string) {
  // Require opposite sides of a recorded choice, not just mentions of a test and a spec.
  return text.split(/[。；;！？!?\n]|(?<=[.])\s+/).some((sentence) => {
    const parts = sentence.split(alternatives);
    if (parts.length !== 2) return false;
    const left = parts[0]!
      .trim()
      .replace(/[,，]$/, "")
      .split(/[,，]/)
      .at(-1)!;
    const right = parts[1]!.split(/[,，]/, 1)[0]!;
    return (
      (contract.test(left) && (implementation.test(right) || editSymbol.test(right))) ||
      (contract.test(right) && (implementation.test(left) || editSymbol.test(left)))
    );
  });
}

// Paths, shared review language and the two choices themselves aren't the issue's topic.
function subject(text: string) {
  return text.replace(
    /[\w./-]+\.[a-z]{1,8}\b|契约|规范|约定|设计|实现|代码|行为|当前|现有|测试|还是|应该|修改|更新|修复|对齐|保持|返回|抛错|\b(?:contract|spec(?:ification)?|design|implementation|code|behavio[u]?r|tests?|instead|update|change|fix|keep|current|return|throw|according|documented|align|use|either|or)\b/gi,
    " ",
  );
}

const uncertain =
  /如果|除非|若|取决于|(?:待|尚未|未能)(?:核实|确认|验证)|(?:无法|不能|不足以)(?:说明|证明|确认|排除)|未知|不确定|不清楚|可能|\b(?:if|unless|depends?|unknown|unclear|unverified|may|might|cannot (?:confirm|exclude|rule out))\b/i;
const deferral =
  /(?:另开|另起|单独(?:做|开)?|放到后续)\s*(?:PR|change|改动|变更)|\b(?:separate|follow[- ]up|later) (?:PR|change|pull request)\b/i;
const refactor = /重构|结构性维护|结构(?:调整|拆分)|\b(?:refactor(?:ing)?|restructuring)\b/i;
const noCorrectnessImpact =
  /不影响(?:功能)?正确性|未(?:显示|发现|见)[^；;。，,]{0,16}(?:正确性(?:问题|影响)|影响正确性)|\b(?:no (?:known |observed )?correctness (?:impact|issues?|problems?)|(?:does not|doesn't) affect correctness)\b/i;
const required =
  /迁移|必须|(?:不可|不能|不应|不得)(?:推迟|延后|延期|另开)|合并(?:前提|条件)|(?:阻塞|阻断)(?:发布|合并)|\b(?:migrations?|must|required|prerequisite|blocks? (?:the )?merge|cannot defer)\b/i;
const prerequisite =
  /必须|(?:必要|前置)条件|需要先|(?:修复|修正|合并|发布).{0,24}(?:依赖|前提)|\b(?:requires?|required|prerequisite|must|depends? on)\b/i;

/** An author-facing action only. Unrecognized or ambiguous prose stays in the original pending list. */
export function authorAction(
  pending: PendingObservation,
  problems: readonly CodeProblem[],
  sources: ReadonlyMap<string, CodeSourceItem>,
): AuthorAction | undefined {
  if (pending.kind !== "author" || pending.read || !pending.evidenceIds.length) return;
  for (const id of pending.evidenceIds) {
    const role = sources.get(id)?.role;
    if (role !== "target" && role !== "context") return;
  }
  const { question, reason } = pending;
  const text = `${question}\n${reason}`;
  if (
    uncertain.test(text) ||
    /[?？][\s\S]*\S/.test(question.trim()) ||
    /[?？]|是否|能否|\bwhether\b/i.test(reason)
  )
    return;
  if (deferral.test(question)) {
    if (
      !refactor.test(text) ||
      !noCorrectnessImpact.test(reason) ||
      required.test(text) ||
      prerequisite.test(reason)
    )
      return;
    const topic = /^(.+?)[，,]\s*(?:是)?在(?:本|当前)\s*PR/i.exec(question)?.[1];
    const proposal = subject(topic ?? question).replace(
      /重构|拆出|拆分|结构性维护|\b(?:refactor(?:ing)?|pr|change)\b/gi,
      " ",
    );
    // A shared file alone isn't a dependency. Look for this specific proposal
    // in a recorded prerequisite, including one under a different criterion.
    for (const problem of problems) {
      if (!problem.evidenceIds.some((id) => pending.evidenceIds.includes(id))) continue;
      for (const part of [problem.title, problem.condition, problem.rationale, problem.impact]) {
        for (const clause of part.split(/[。；;！？!?]|(?<=[.])\s+/)) {
          if (!prerequisite.test(clause)) continue;
          if (questionsPremise(proposal, subject(clause))) return;
          if (
            /(?:这项|该|上述)(?:重构|拆分)|\bthis refactor(?:ing)?\b/i.test(clause) &&
            questionsPremise(proposal, subject(problem.title))
          )
            return;
        }
      }
    }
    return {
      kind: "scope",
      action: `${topic ? `${topic}：` : `${question} `}建议另开 PR，避免扩大本次审查范围。${reason.trim()}`,
    };
  }
  if (!choosesContract(text)) return;
  const ids = new Set(pending.evidenceIds);
  if (ids.size < 2) return;
  const topic = subject(question);
  let match: CodeProblem | undefined;
  for (const problem of problems) {
    if (
      problem.criterionId !== pending.criterionId ||
      problem.evidenceIds.length !== ids.size ||
      !pending.evidenceIds.every((id) => problem.evidenceIds.includes(id)) ||
      !contract.test(`${problem.title} ${problem.impact} ${problem.rationale}`) ||
      !questionsPremise(subject(`${problem.title} ${problem.condition}`), topic)
    )
      continue;
    if (match) return;
    match = problem;
  }
  if (!match) return;
  const tests = /测试|\btests?\b/i.test(`${text} ${match.rationale}`) ? "和测试" : "";
  return {
    kind: "contract",
    problemId: match.id,
    action: `请确认以哪一方为准：若保留契约，让实现${tests}与其一致；若保留现有行为，更新契约。`,
  };
}
