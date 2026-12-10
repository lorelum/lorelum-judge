import { CODE_STANDARDS, type EvaluationPorts, evaluateCode } from "@lorelum/judge";
import { isModelPortError, type ModelPort } from "@lorelum/judge-runtime";
import type { ConfiguredSelection, Emit } from "./controller-context.js";
import { reviewMethod } from "./formal-retry.js";
import { observeModelHttp } from "./model.js";
import { reviewFailureMessage } from "./model-failure.js";
import { REVIEW_TEST_CODE, REVIEW_TEST_TIMEOUT_MS } from "./review-test-sample.js";
import { WorkspaceRejection } from "./workspace-contract.js";

export type ReviewTestState = {
  status: "running" | "passed" | "failed" | "timed_out";
  stage: "formal" | "validation";
  elapsedMs: number;
  message: string;
  model: string;
};

// Prepare the fixed one-criterion plan locally. Only the formal judge prompt leaves the host.
const preparation = JSON.stringify({
  task: "inspect",
  focus: [],
  standards: ["behavior"],
  requirements: [],
  reads: [],
  excluded: CODE_STANDARDS.filter(({ id }) => id !== "behavior").map(({ id }) => ({
    id,
    reason: "自检只评价样例的可见行为。",
  })),
});

export async function runReviewTest(
  options: {
    model: ModelPort;
    method: EvaluationPorts["method"];
    signal: AbortSignal;
    failureMessage: (error: unknown) => string;
    validating: () => void;
  },
  timeoutMs = REVIEW_TEST_TIMEOUT_MS,
): Promise<ReviewTestState> {
  const start = performance.now();
  let headers = "";
  let received = false;
  let formalRequested = false;
  let failure: { message: string; timeout: boolean } | undefined;
  const finish = (status: ReviewTestState["status"], message: string): ReviewTestState => ({
    status,
    stage: received ? "validation" : "formal",
    elapsedMs: Math.round(performance.now() - start),
    message: message + headers,
    model: options.method.model.name,
  });
  try {
    const review = await evaluateCode(
      {
        target: { kind: "snippet", name: "sample.ts", text: REVIEW_TEST_CODE },
        request:
          "只评价固定样例在两个 number 参数下的可见行为，用一句简短的中文总结说明结论和依据。",
      },
      {
        method: options.method,
        signal: options.signal,
        timeoutMs,
        limits: { maxContextRounds: 0 },
        model: {
          async generate(request) {
            if (request.runId.startsWith("code-preparation-"))
              return { kind: "message", content: preparation };
            if (formalRequested) throw new Error("Only one formal request is authorized");
            formalRequested = true;
            try {
              const response = await observeModelHttp(
                (status, format) => {
                  if (!headers)
                    headers = ` 第 ${((performance.now() - start) / 1000).toFixed(1)} 秒收到 HTTP ${status}（${format}）。`;
                },
                () => options.model.generate(request),
              );
              request.signal.throwIfAborted();
              received = true;
              options.validating();
              return response;
            } catch (error) {
              failure = {
                message: options.failureMessage(error),
                timeout: isModelPortError(error) && error.code === "timeout",
              };
              throw error;
            }
          },
        },
      },
    );
    if (
      performance.now() - start >= timeoutMs ||
      (review.ok && review.value.issues.some(({ code }) => code === "timeout"))
    )
      return finish(
        "timed_out",
        !headers
          ? "自检超时：时限内未收到 HTTP 响应头。"
          : received
            ? "自检超时：已取得回复，时限内未完成结果校验。"
            : "自检超时：已收到响应头，时限内未取得完整回复。",
      );
    if (failure) return finish(failure.timeout ? "timed_out" : "failed", failure.message);
    if (!received) return finish("failed", "未能完成固定样例的正式评价请求。");
    // evaluateCode has already validated the report and derived its completeness. A parsed
    // partial result or an empty author report is not a successful end-to-end diagnostic.
    if (!review.ok || review.value.status !== "completed") {
      const code = review.ok ? review.value.execution?.attempts[0]?.failure?.code : undefined;
      const message =
        code === "truncated_response"
          ? "模型回复达到输出上限，未取得完整评价。"
          : code &&
              ["malformed_json", "invalid_wrapper", "duplicate_key", "invalid_shape"].includes(code)
            ? "模型已返回回复，但正文不是可解析的单个评价 JSON 对象。"
            : "模型已返回回复，但评价判断、引用或完整性未通过校验。";
      return finish("failed", message);
    }
    if (!review.value.result?.summary.some(({ text }) => text.trim()))
      return finish("failed", "评价结果缺少非空的可读总结。");
    return finish("passed", "正式评价已完成，结构化结果及可读结论通过校验。");
  } catch {
    return finish("failed", "宿主未能完成固定样例的评价自检。");
  }
}

/** Only the selected model and the built-in sample enter this capability. */
export class ReviewTestController {
  #active: { controller: AbortController; startedAt: number } | undefined;
  #state: ReviewTestState | null = null;

  constructor(private readonly emit: Emit) {}

  get running(): boolean {
    return this.#active !== undefined;
  }

  view(): ReviewTestState | null {
    return this.#state && this.#active
      ? { ...this.#state, elapsedMs: Math.round(performance.now() - this.#active.startedAt) }
      : this.#state;
  }

  reset(): void {
    const active = this.#active;
    this.#active = undefined;
    this.#state = null;
    if (active) {
      active.controller.abort();
      this.emit("model", "result", "cancelled", "$model.reviewTest");
    }
  }

  start(selected: ConfiguredSelection): void {
    if (this.running) throw new WorkspaceRejection("Model review test already running");
    const method = reviewMethod(selected, selected.fastReviewModel ? "fast" : "standard");
    const active = { controller: new AbortController(), startedAt: performance.now() };
    this.#active = active;
    this.#state = {
      status: "running",
      stage: "formal",
      elapsedMs: 0,
      model: selected.config.model,
      message: "正在向所选模型发送固定样例进行正式评价。",
    };
    this.emit("model", "started", "started", "$model.reviewTest");
    void runReviewTest({
      model: selected.fastReviewModel ?? selected.model,
      method,
      signal: active.controller.signal,
      failureMessage: reviewFailureMessage,
      validating: () => {
        if (this.#active !== active || !this.#state) return;
        this.#state.stage = "validation";
        this.#state.message = "已取得模型回复，正在校验正式评价结果。";
        this.emit("model", "started", "started", "$model.reviewTest");
      },
    }).then((result) => {
      if (this.#active !== active) return;
      this.#active = undefined;
      this.#state = result;
      this.emit(
        "model",
        "result",
        result.status === "passed" ? "completed" : result.status,
        "$model.reviewTest",
      );
    });
  }
}
