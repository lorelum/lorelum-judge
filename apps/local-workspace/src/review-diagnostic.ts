import { modelFailureReasonMessage } from "./model-failure-reasons.js";
import {
  concreteMaterialGaps,
  coverageDiagnostic,
  failedRequestScope,
} from "./reading-material-gaps.js";
import { isReviewFailureCode, type ReviewTrace, reviewFieldPath } from "./review-trace.js";
import { hasEvaluationMismatch } from "./review-validity.js";
import type { AnalysisKind, AnalysisResult } from "./workspace-contract.js";

type Issue = NonNullable<AnalysisResult["issues"]>[number];

const collectionLimits: Record<string, string> = {
  byte_or_file_limit: "采集材料达到字节或文件数量上限",
  byte_limit: "采集材料达到总字节上限",
  file_limit: "单个文件超过读取字节上限",
  entry_limit: "目录枚举达到条目上限",
  request_limit: "来源请求次数达到上限",
  response_limit: "单次来源响应超过字节上限",
};

// Never quote validation messages: some interpolate IDs from rejected model output.
function fieldDiagnostic({ code, path, message }: Issue): string | undefined {
  if (!path || path.length > 256 || !reviewFieldPath.test(path)) return;
  if (code === "schema") {
    const missing = /^required: must have required property '([A-Za-z]+)'$/.exec(message)?.[1];
    if (missing && reviewFieldPath.test(`${path}.${missing}`))
      return `校验字段：${path}.${missing}（缺少必填字段）`;
  }
  if (
    code === "report_mismatch" &&
    /^\$\.pending\[\d+\]\.read$/.test(path) &&
    message === "only an evidence gap may request one ordered range of up to 24 lines"
  )
    return `校验字段：${path}\n补读请求未采纳：只有证据不足的待确认项（kind=evidence）可以请求补读；请求必须是一个起止行有序、最多 24 行（含首尾）的区间。记录未区分违反了哪一项。`;
  return `校验字段：${path}（${code}）`;
}

function transportDiagnostic({ code, message }: Issue): string | undefined {
  if (code === "timeout") return "传输诊断：本轮请求超时。";
  if (code !== "network_error") return;
  const status = /模型服务已返回 HTTP ([1-5]\d\d)，但未能读取完整回复/.exec(message)?.[1];
  const detail = status
    ? `已收到 HTTP ${status}，但未能读取完整回复。`
    : message.includes("模型请求未收到 HTTP 响应")
      ? "模型请求未收到 HTTP 响应。"
      : "网络请求未完成。";
  const stream = message.includes("the model stream ended before its completion marker")
    ? "响应流在结束标记之前中断。"
    : "";
  return `传输诊断：${detail}${stream}`;
}

/** Only explain a failed formal call belonging to this result. A preparation
 * or suggestions call on the same turn is not evidence about its response. */
export function formalTransportFailure(result: AnalysisResult, trace?: ReviewTrace) {
  const call = trace?.calls.findLast((entry) => entry.stage === "formal");
  const code = call?.failureCode;
  if (
    result.status !== "failed" ||
    !call ||
    (code !== "network_error" && code !== "invalid_response")
  )
    return;
  if (!result.issues?.some((issue) => issue.code === code)) return;
  const elapsed = (at: number) => `${((at - call.startedAt) / 1000).toFixed(1)} 秒`;
  const facts = [];
  if (call.headersAt !== undefined && call.httpStatus !== undefined)
    facts.push(
      `请求发出 ${elapsed(call.headersAt)} 后收到 HTTP ${call.httpStatus}${call.format ? `（${call.format}）` : ""}。`,
    );
  if (call.finishedAt !== undefined)
    facts.push(
      `总用时 ${elapsed(call.finishedAt)}，${code === "invalid_response" ? "读取或解析响应失败" : "传输失败"}；${call.firstTextAt === undefined ? "此前未记录到可显示的正文" : "已收到部分正文，但没有完整回复"}。`,
    );
  const reason = modelFailureReasonMessage(call.reason);
  if (reason) facts.push(reason);
  else if (code === "invalid_response")
    facts.push("这条记录没有保留具体的读取或解析错误，不能根据耗时判定为超时。");
  else if (
    result.issues.some(
      (issue) =>
        issue.code === code &&
        issue.message.includes("the model stream ended before its completion marker"),
    )
  )
    facts.push("响应流在结束标记之前中断。");
  if (!facts.length) return;
  const support = [];
  if (call.inputChars !== undefined)
    support.push(`正式请求：${call.inputChars} 个消息字符（不是 token 数）。`);
  if (call.requestId) support.push(`可用此请求 ID 核对服务商日志：${call.requestId}`);
  return { summary: `正式评价：${facts.join("")}`, support };
}

/** Copyable host facts for this result only. Do not substitute the latest review or raw attempt. */
export function reviewDiagnostic(
  kind: AnalysisKind,
  result: AnalysisResult,
  trace?: ReviewTrace,
): string {
  const report = result.report;
  const evaluation = report && "source" in report ? report : null;
  const details = new Set<string>();
  const codes = new Set<string>();
  const formal = kind === "evaluation" ? formalTransportFailure(result, trace) : undefined;
  if (formal) {
    details.add(formal.summary);
    for (const fact of formal.support) details.add(fact);
  }
  let collectionLimited = false;
  const add = (issue: Issue) => {
    if (Object.hasOwn(collectionLimits, issue.code)) {
      if (!codes.has(issue.code))
        details.add(`采集限制：${collectionLimits[issue.code]}。这不是未展示的文件数或行数。`);
      codes.add(issue.code);
      collectionLimited = true;
      return;
    }
    if (!isReviewFailureCode(issue.code)) return;
    codes.add(issue.code);
    const field = fieldDiagnostic(issue);
    if (field) details.add(field);
    const transport = transportDiagnostic(issue);
    if (transport && !formal) details.add(transport);
  };
  for (const issue of result.issues ?? []) add(issue);
  const preparationIssue = evaluation?.issues.findLast(
    (issue) => issue.code === "preparation_failed",
  );
  for (const issue of evaluation?.issues ?? []) add(issue);
  if (preparationIssue) {
    details.add(preparationIssue.message);
    const preparation = trace?.calls.findLast((call) => call.stage === "preparation");
    if (preparation?.finishReason === "stop" && preparation.firstTextAt !== undefined)
      details.add("准备模型已返回正文并正常结束；这不代表准备计划通过校验。");
  }
  if (report && "gaps" in report) for (const issue of report.gaps) add(issue);
  for (const [index, attempt] of evaluation?.execution?.attempts.entries() ?? []) {
    if (!formal && attempt.failure?.code === "invalid_response") {
      const status = attempt.failure.httpStatus;
      details.add(
        `正式评价：响应读取或解析失败${status === undefined ? "" : `（HTTP ${status}）`}。此报告未附可核对的传输细节。`,
      );
    }
    for (const issue of attempt.issues ?? []) add(issue);
    if (!attempt.startedAt || !attempt.finishedAt) continue;
    const ms = Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt);
    if (Number.isFinite(ms) && ms >= 0)
      details.add(`第 ${index + 1} 次正式评价：${(ms / 1000).toFixed(1)} 秒（${attempt.status}）`);
  }
  if (kind === "evaluation") {
    const request = evaluation && failedRequestScope(evaluation);
    const requestCoverage =
      request &&
      (result.materialGaps !== undefined && typeof result.changeCoverage === "object"
        ? result.changeCoverage
        : request.coverage);
    if (requestCoverage) {
      const { total, acquired, visible } = requestCoverage;
      details.add(
        `固定 PR 共 ${total} 个变更文件；完整采集 ${acquired} 个，宿主正式请求完整纳入 ${visible} 个。请求记录不能证明模型已处理这些文件。`,
      );
    } else if (preparationIssue && !evaluation?.execution) {
      const coverage = result.changeCoverage;
      if (coverage && typeof coverage !== "string") {
        details.add(
          `固定 PR 共 ${coverage.total} 个变更文件；完整采集 ${coverage.acquired} 个。未发出正式评价请求。`,
        );
      } else details.add("未发出正式评价请求。");
    } else if (result.changeCoverage) details.add(coverageDiagnostic(result.changeCoverage));
    if (hasEvaluationMismatch(evaluation, result.issues)) {
      const retained = !report && !result.text ? result.observations?.length : 0;
      details.add(
        retained
          ? `仍可使用：本轮保留了 ${retained} 条局部观察，可单独阅读和复制；这不是完整评价，不能据此生成修改建议或启动计划。`
          : "没有保留下来可单独使用的局部观察；需要重新评价才能取得正式结论。",
      );
    }
    // materialGaps is the host's saved acquisition/projection record, not a model limitation.
    const scope =
      result.materialGaps ??
      request?.materialGaps ??
      (evaluation && concreteMaterialGaps(evaluation));
    if (scope) details.add(scope);
    else if (collectionLimited)
      details.add("本轮记录未指出具体文件或行段的展示缺口，不能从采集上限倒推出缺失位置。");
  }
  if (codes.size) details.add(`诊断码：${[...codes].join(", ")}`);
  return [...details].join("\n") || "本轮没有记录更具体的诊断。";
}
