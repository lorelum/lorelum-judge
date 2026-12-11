import type {
  CodeEvaluationReport,
  CodeProjectionMode,
  CodeSourceItem,
  EvidenceItem,
  projectVisibleCodeSource,
} from "@lorelum/judge-protocol";
import { isProviderTransportFailure } from "@lorelum/provider-openai-compatible/diagnostics";

export function identifiers(text: string): Set<string> {
  return new Set(text.match(/[\w@/-]+(?:\.[\w@/-]+)*/g) ?? []);
}

export function mentioned(path: string, words: ReadonlySet<string>): boolean {
  const file = path.split(/[/\\]/).at(-1) || path;
  // Strip one extension only: “reader” does not identify reader.test.ts.
  return words.has(path) || words.has(file) || words.has(file.replace(/\.[^.]+$/, ""));
}

type Range = [number, number];
type Revision = {
  side: CodeSourceItem["side"];
  version: string;
  last: number;
  whole: boolean;
  recorded: boolean;
  presented: boolean;
  truncated: boolean;
  shown: Range[];
  possible: Range[];
};

// Keep full files as intervals rather than enumerating every line. Sorting also
// handles out-of-order, overlapping excerpts recovered on a later attempt.
function missing(ranges: Range[], last: number): Range[] {
  let next = 1;
  const holes: Range[] = [];
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (start > next) holes.push([next, start - 1]);
    next = Math.max(next, end + 1);
  }
  if (next <= last) holes.push([next, last]);
  return holes;
}

function lineList(ranges: Range[]): string {
  const text = ranges.slice(0, 3).map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`));
  return `${text.join("、")}${ranges.length > 3 ? " 等" : ""}`;
}

const sideLabels = { old: "修改前", new: "修改后", current: "当前" } as const;

type ProjectLines = typeof projectVisibleCodeSource;

type Attempt = NonNullable<CodeEvaluationReport["execution"]>["attempts"][number];

// These failures occur during transport or while reading the submitted request's
// response. Do not treat an arbitrary adapter error as proof of submission.
const requestFailureCodes: Record<string, true> = {
  unsupported_response_kind: true,
  truncated_response: true,
  malformed_json: true,
  duplicate_key: true,
  invalid_wrapper: true,
  invalid_shape: true,
  invalid_input: true,
};

// A rendered bundle alone describes preparation, not a request. Bind it to the
// failed model call; never merge its projection into the evidence of a usable repeat.
function failedRequestAttempt(report: CodeEvaluationReport): Attempt | undefined {
  const execution = report.execution;
  if (
    report.status !== "failed" ||
    report.result ||
    !execution ||
    execution.sourceIdentity !== report.sourceIdentity ||
    execution.plannedCount !== 1 ||
    execution.attempts.length !== 1
  )
    return;
  const [attempt] = execution.attempts;
  const method = execution.instrument.method;
  const request = attempt.llm?.request;
  if (
    attempt.status !== "failed" ||
    !attempt.evidenceBundle?.items.length ||
    method.kind !== "llm" ||
    !request?.renderIdentity ||
    request.renderIdentity !== request.messagesIdentity ||
    request.promptIdentity !== method.promptIdentity ||
    request.endpointIdentity !== method.endpointIdentity ||
    request.modelProvider !== method.model.provider ||
    request.model !== method.model.name
  )
    return;
  const failure = attempt.failure;
  // Endpoint/configuration checks can fail locally after request facts exist.
  // Count a request handed to transport, not a local rejection of its construction.
  if (
    attempt.llm?.response ||
    attempt.rawResult !== undefined ||
    (failure?.category === "provider" &&
      (failure.httpStatus !== undefined ||
        isProviderTransportFailure(failure.code) ||
        Object.hasOwn(requestFailureCodes, failure.code)))
  )
    return attempt;
}

// Repetitions share one input. Replay the longest recorded prefix only when
// every truncation agrees on the original length and that length matches the source.
function replayPrefix(
  entries: EvidenceItem[],
  item: CodeSourceItem,
  project: ProjectLines,
  mode: CodeProjectionMode,
) {
  let longest: EvidenceItem["render"];
  for (const { status, render } of entries) {
    if ((status !== "present" && status !== "contradiction") || render?.state !== "truncated")
      continue;
    if (
      !Number.isSafeInteger(render.renderedLength) ||
      render.renderedLength <= 0 ||
      render.renderedLength >= render.originalLength ||
      (longest && longest.originalLength !== render.originalLength)
    )
      return;
    if (!longest || render.renderedLength > longest.renderedLength) longest = render;
  }
  if (!longest) return;
  const visible = project(item, longest, mode);
  if (visible.originalLength === longest.originalLength) return visible.completeLines;
}

function addShown(
  ranges: Range[],
  item: CodeSourceItem,
  allowed: readonly number[] | undefined,
  projected?: ReadonlySet<number>,
) {
  const lines = allowed ?? projected;
  if (!lines) {
    if (item.endLine >= item.startLine) ranges.push([item.startLine, item.endLine]);
    return;
  }
  for (const n of lines) {
    if (n < item.startLine || n > item.endLine || (allowed && projected && !projected.has(n)))
      continue;
    const previous = ranges.at(-1);
    if (previous && previous[1] + 1 === n) previous[1] = n;
    else ranges.push([n, n]);
  }
}

function recordedRevisions(
  report: CodeEvaluationReport,
  project?: ProjectLines,
  scope: "review" | "formal" | Attempt = "review",
) {
  const { source, execution, evidenceRecovery: recovery } = report;
  const method = execution?.instrument.method;
  let mode: CodeProjectionMode | undefined;
  if (
    project &&
    execution?.sourceIdentity === report.sourceIdentity &&
    method?.parserVersion === "lorelum.judge.review-parser/v2"
  ) {
    if (
      method.kind === "llm" &&
      method.compilerVersion === "lorelum.judge.review-compiler/v2" &&
      method.renderVersion === "lorelum.judge.prompt-render/v2"
    )
      mode = "escaped";
    else if (
      method.kind === "program" &&
      method.implementationVersion === "lorelum.judge.review-execution/v2" &&
      method.resultProtocolVersion === "lorelum.judge.review-result/v2"
    )
      mode = "plain";
  }
  const manifests = new Map<string, EvidenceItem[]>();
  let attemptCount = 0;
  for (const attempt of execution?.attempts ?? []) {
    if (attempt !== scope && attempt.status !== "partial" && attempt.status !== "completed")
      continue;
    attemptCount++;
    for (const entry of attempt.evidenceBundle?.items ?? []) {
      const entries = manifests.get(entry.id);
      if (entries) entries.push(entry);
      else manifests.set(entry.id, [entry]);
    }
  }
  const byPath = new Map<string, Revision[]>();
  const add = (item: CodeSourceItem, supplemental = false) => {
    if (item.role !== "target" && item.role !== "context") return;
    const list = byPath.get(item.path) ?? [];
    let rev = list.find((r) => r.side === item.side && r.version === item.version);
    if (!rev) {
      rev = {
        side: item.side,
        version: item.version,
        last: 0,
        whole: false,
        recorded: false,
        presented: false,
        truncated: false,
        shown: [],
        possible: [],
      };
      list.push(rev);
      byPath.set(item.path, list);
    }
    rev.last = Math.max(rev.last, item.endLine);
    rev.whole ||= item.complete;
    const entries = supplemental ? undefined : manifests.get(item.id);
    const allowed = supplemental ? undefined : execution?.shownLines?.[item.id];
    const received = supplemental && !!recovery?.responseIdentity && !!recovery.requestIdentity;
    const known =
      received ||
      !!entries?.some(
        (entry) =>
          (entry.status === "present" || entry.status === "contradiction") &&
          (entry.render?.state === "rendered" ||
            (!entry.render && execution?.instrument.method.kind === "program")),
      );
    // A selected line can still fall outside a truncated prompt. Without a
    // complete-line manifest, do not invent the boundary from a character count.
    const truncated = !!entries?.some(
      (entry) =>
        (entry.status === "present" || entry.status === "contradiction") &&
        entry.render?.state === "truncated",
    );
    const prefix =
      !known && truncated && project && mode && entries
        ? replayPrefix(entries, item, project, mode)
        : undefined;
    const uncertain =
      !known &&
      (!entries
        ? !supplemental || !!recovery?.requestIdentity
        : entries.length < attemptCount ||
          (truncated && !prefix) ||
          entries.some(
            (entry) =>
              (entry.status === "present" || entry.status === "contradiction") && !entry.render,
          ));
    rev.recorded ||= !!entries || received || !!allowed;
    rev.truncated ||= truncated && !prefix;
    if (known || prefix) {
      rev.presented = true;
      addShown(rev.shown, item, allowed, prefix);
    }
    if (uncertain) addShown(rev.possible, item, allowed);
  };
  for (const item of source.items) add(item);
  if (scope === "review" && recovery) add(recovery.item, true);
  return byPath;
}

export type ChangeCoverage = { total: number; acquired: number; visible: number };

export function coverageDiagnostic(coverage: ChangeCoverage | string): string {
  if (typeof coverage === "string") return coverage;
  return `固定 PR 共 ${coverage.total} 个变更路径；已完整采集 ${coverage.acquired} 个，正式模型输入完整展示 ${coverage.visible} 个（修改文件计入新旧两侧）。`;
}

export function staticReviewFooter(coverage?: ChangeCoverage | string): string {
  if (typeof coverage === "string") {
    // Older display-only snapshots retained this host sentence instead of the counters.
    const counts =
      /^固定 PR 共 (\d+) 个变更路径；已完整采集 (\d+) 个，正式模型输入完整展示 (\d+) 个（修改文件计入新旧两侧）。$/.exec(
        coverage,
      );
    coverage = counts
      ? { total: Number(counts[1]), acquired: Number(counts[2]), visible: Number(counts[3]) }
      : undefined;
  }
  if (!coverage || !coverage.total) return "本次仅静态阅读，未运行代码或测试。";
  const { visible, total } = coverage;
  const reach =
    visible === total
      ? `已覆盖全部 ${total} 个变更文件`
      : `${total} 个变更文件中完整覆盖 ${visible} 个`;
  return `本次仅静态阅读（${reach}，未运行代码或测试）。`;
}

/** Count paths, not blobs, repetitions, or model-selected fragments. A modified
 * path needs both pinned versions; a supplemental model is not the formal review. */
export function changeCoverage(
  report: CodeEvaluationReport,
  project?: ProjectLines,
): ChangeCoverage | undefined {
  return pathCoverage(report, undefined, project);
}

function pathCoverage(
  report: CodeEvaluationReport,
  revisions?: Map<string, Revision[]>,
  project?: ProjectLines,
) {
  const [pin] = report.source.comparisons;
  if (
    !pin ||
    pin.changedPathCount === undefined ||
    !pin.addedPaths ||
    !pin.deletedPaths ||
    report.source.comparisons.length !== 1 ||
    pin.kind !== "pull:merge-base"
  )
    return;
  const targets = new Set(
    report.source.items.filter((item) => item.role === "target").map((item) => item.path),
  );
  const added = new Set(pin.addedPaths);
  const deleted = new Set(pin.deletedPaths);
  const versions = revisions ?? recordedRevisions(report, project, "formal");
  let acquired = 0,
    visible = 0;
  for (const path of targets) {
    const list = versions.get(path) ?? [];
    const required = [
      ...(added.has(path)
        ? []
        : [list.find((v) => v.side === "old" && v.version === pin.mergeBase)]),
      ...(deleted.has(path) ? [] : [list.find((v) => v.side === "new" && v.version === pin.head)]),
    ];
    if (!required.length || !required.every((v) => v?.whole)) continue;
    acquired++;
    // A rendered empty revision has no line interval, unlike a withheld one.
    if (required.every((v) => v?.presented && !missing(v.shown, v.last).length)) visible++;
  }
  return { total: pin.changedPathCount, acquired, visible };
}

/** Display-only scope of the failed request, not evidence of endpoint processing
 * or a substitute for the coverage of an assessed review. Recompute from the
 * report so legacy display-only counters cannot turn a submitted manifest into zero. */
export function failedRequestScope(report: CodeEvaluationReport, project?: ProjectLines) {
  const attempt = failedRequestAttempt(report);
  if (!attempt) return;
  const revisions = recordedRevisions(report, project, attempt);
  return {
    coverage: pathCoverage(report, revisions),
    materialGaps: describeGaps(report, revisions),
  };
}

/** The recorded limits of the review, not a conclusion about code or a request to its author. */
export function concreteMaterialGaps(report: CodeEvaluationReport, project?: ProjectLines): string {
  const scope = failedRequestAttempt(report) ?? "review";
  return describeGaps(report, recordedRevisions(report, project, scope));
}

function describeGaps(report: CodeEvaluationReport, byPath: Map<string, Revision[]>): string {
  const { source, execution, evidenceRecovery: recovery } = report;

  const omitted = new Set(source.omitted);
  const gaps: { path: string; text: string; rank: number }[] = [];
  const pending =
    report.result?.pending.filter((p) => !recovery?.observation || p.id !== recovery.pendingId) ??
    [];
  const uncertain = (report.result?.verdicts ?? []).filter(
    (v) => v.verdict === "unknown" || v.verdict === "insufficient",
  );
  const words = identifiers(
    [
      ...pending.map((p) => `${p.read?.path ?? ""} ${p.question} ${p.reason}`),
      ...uncertain.map((v) => v.rationale),
    ].join(" "),
  );
  const cited = new Set([...pending, ...uncertain].flatMap((entry) => entry.evidenceIds));
  const citedPaths = new Set(source.items.filter((s) => cited.has(s.id)).map((s) => s.path));
  for (const path of omitted) {
    const versions = byPath.get(path) ?? [];
    const pins = source.comparisons.map((pin) => ({
      old: versions.some((r) => r.side === "old" && r.version === (pin.mergeBase ?? pin.base)),
      head: versions.some((r) => r.side === "new" && r.version === pin.head),
      added: pin.addedPaths?.includes(path),
      deleted: pin.deletedPaths?.includes(path),
    }));
    const pin = pins.length === 1 ? pins[0] : undefined;
    let side = "";
    if (pin && !pin.head && (pin.added || (pin.old && pin.deleted === false))) side = "（修改后）";
    else if (pin && !pin.old && (pin.deleted || (pin.head && pin.added === false)))
      side = "（修改前）";
    else if (versions.length) {
      // An omission is per path, not per revision. Only clear it when the
      // applicable sides are accounted for; otherwise don't guess which failed.
      if (pins.every((p) => (p.old || p.added) && (p.head || p.deleted))) continue;
      gaps.push({ path, text: `${path}：采集时曾遗漏，记录未指明版本`, rank: 0 });
      continue;
    }
    gaps.push({ path, text: `未取得 ${path}${side}`, rank: 0 });
  }
  for (const [path, versions] of byPath) {
    for (const rev of versions) {
      if (!rev.recorded && rev.whole && !omitted.has(path) && !execution) continue;
      const unconfirmed = missing(rev.shown, rev.last);
      const absent = rev.possible.length
        ? missing([...rev.shown, ...rev.possible], rev.last)
        : unconfirmed;
      const uncertain =
        unconfirmed.length !== absent.length ||
        unconfirmed.some(([a, b], index) => a !== absent[index]?.[0] || b !== absent[index]?.[1]);
      const facts: string[] = [];
      if (absent.length) facts.push(`第 ${lineList(absent)} 行未完整展示`);
      if (uncertain) {
        if (rev.truncated) facts.push("展示被截断，未记录完整行边界");
        else facts.push(rev.recorded ? "展示范围记录不全" : "无展示范围记录");
      }
      if (!rev.whole)
        facts.push(
          rev.last ? `取得的片段最远到第 ${rev.last} 行，文件末行未知` : "未取得完整文件，末行未知",
        );
      if (!facts.length) continue;
      const version = versions.some((v) => v !== rev && v.side === rev.side)
        ? `，${rev.version}`
        : "";
      const label =
        rev.side === "current" && !version ? path : `${path}（${sideLabels[rev.side]}${version}）`;
      gaps.push({
        path,
        text: `${label}：${facts.join("，")}`,
        rank: rev.recorded || !rev.whole ? 1 : 2,
      });
    }
  }
  if (!gaps.length) return "";
  const priority = (gap: (typeof gaps)[number]) =>
    mentioned(gap.path, words) ? 0 : citedPaths.has(gap.path) ? 1 : 2;
  gaps.sort((a, b) => priority(a) - priority(b) || a.rank - b.rank);
  const first = gaps[0]!;
  const examples = gaps.filter((g) => priority(g) === priority(first)).slice(0, 4);
  return `材料范围：${examples.map((g) => g.text).join("；")}${examples.length < gaps.length ? `；另有 ${gaps.length - examples.length} 项范围限制` : ""}。`;
}
