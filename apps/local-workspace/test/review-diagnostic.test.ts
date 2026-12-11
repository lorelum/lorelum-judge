import { expect, test } from "bun:test";
import { reviewDiagnostic } from "../src/review-diagnostic.js";
import type { ReviewTrace } from "../src/review-trace.js";
import type { AnalysisResult } from "../src/workspace-contract.js";

const limit = { code: "byte_or_file_limit", message: "Source output budget exhausted" };
const mismatch = {
  code: "report_mismatch",
  path: "$.pending[0].read",
  message: "only an evidence gap may request one ordered range of up to 24 lines",
};
const failed: AnalysisResult = { status: "failed", report: null, text: null, issues: null };

test("the saved failed round distinguishes the rejected read, retained observations, and gaps on each revision", () => {
  const diagnostic = reviewDiagnostic("evaluation", {
    ...failed,
    issues: [limit, limit, mismatch],
    observations: [
      { kind: "minor", text: "private observation text", citations: [] },
      { kind: "question", text: "private question", citations: [] },
    ],
    materialGaps:
      "材料范围：src/cache.ts（修改后）：第 63–338 行未完整展示；src/cache.ts（修改前）：第 1–318 行未完整展示。",
  });
  expect(diagnostic).toContain("$.pending[0].read");
  expect(diagnostic).toContain("kind=evidence");
  expect(diagnostic).toContain("起止行有序、最多 24 行（含首尾）");
  expect(diagnostic).toContain("记录未区分违反了哪一项");
  expect(diagnostic).toContain("2 条局部观察");
  expect(diagnostic).toContain("不是完整评价");
  expect(diagnostic).toContain("修改后）：第 63–338 行未完整展示");
  expect(diagnostic).toContain("修改前）：第 1–318 行未完整展示");
  expect(diagnostic.match(/采集限制：/g)).toHaveLength(1);
  expect(diagnostic).not.toMatch(/2 个文件|private|Source output budget exhausted/);
});

test("a collection limit alone does not imply any particular file, projection or rejected read", () => {
  const diagnostic = reviewDiagnostic("evaluation", { ...failed, issues: [limit] });
  expect(diagnostic).toContain("本轮记录未指出具体文件或行段");
  expect(diagnostic).not.toMatch(/第 \d+ 行|pending|24 行|局部观察/);
});

test("copyable diagnostics keep safe coordinates and transport facts, never rejected text, keys or arbitrary codes", () => {
  const secret = "private-credential";
  const diagnostic = reviewDiagnostic("evaluation", {
    ...failed,
    text: `rejected body ${secret}`,
    issues: [
      { ...mismatch, path: `$.pending[0].${secret}` },
      { ...mismatch, message: secret },
      {
        code: "schema",
        path: "$.pending[3]",
        message: "required: must have required property 'kind'",
      },
      {
        code: "schema",
        path: "$.pending[4]",
        message: `required: must have required property '${secret}'`,
      },
      { code: secret, message: secret },
      {
        code: "network_error",
        message: `模型服务已返回 HTTP 200，但未能读取完整回复（${secret}）。`,
      },
    ],
  });
  expect(diagnostic).toContain("$.pending[3].kind（缺少必填字段）");
  expect(diagnostic).toContain("$.pending[0].read（report_mismatch）");
  expect(diagnostic).toContain("网络请求未完成");
  expect(diagnostic).not.toContain("HTTP 200");
  expect(diagnostic).not.toMatch(/private-credential|rejected body|required property|24 行/);
});

test("a legacy failed formal call explains its last checkpoint without guessing a timeout or borrowing another call's cause", () => {
  const trace: ReviewTrace = {
    id: "turn",
    stage: "formal",
    startedAt: 0,
    updatedAt: 599700,
    status: "failed",
    githubRequests: 0,
    modelRequests: 2,
    calls: [
      { stage: "preparation", startedAt: 0, firstTextAt: 1, reason: "no_choices" },
      {
        stage: "formal",
        startedAt: 10,
        headersAt: 16010,
        finishedAt: 599710,
        failureCode: "invalid_response",
        httpStatus: 200,
        format: "SSE",
        inputChars: 812406,
        requestId: "req-ab12",
      },
    ],
  };
  const result = { ...failed, issues: [{ code: "invalid_response", message: "旧记录无子原因" }] };
  const diagnosis = reviewDiagnostic("evaluation", result, trace);
  for (const fact of [
    "16.0 秒",
    "HTTP 200（SSE）",
    "599.7 秒",
    "未记录到可显示的正文",
    "812406",
    "req-ab12",
    "没有保留",
  ])
    expect(diagnosis).toContain(fact);
  expect(diagnosis).not.toMatch(/请求超时|没有候选回复|已收到部分正文|旧记录无子原因/);
  trace.calls[1]!.firstTextAt = 50000;
  trace.calls[1]!.reason = "invalid_json_event";
  const known = reviewDiagnostic("evaluation", result, trace);
  expect(known).toContain("已收到部分正文");
  expect(known).toContain("JSON");
  expect(known).not.toContain("没有保留");
  expect(reviewDiagnostic("suggestions", result, trace)).not.toContain("req-ab12");
});
