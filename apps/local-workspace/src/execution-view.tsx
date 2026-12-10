import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import type { Ref } from "react";
import { DisclosureView, pretty } from "./disclosure-view.js";
import { type ExecutionFormHandle, ExecutionPermissions } from "./execution-permissions.js";
import type { WorkspaceConnectionView } from "./workspace-connection.js";

const executionReviewStatuses = {
  completed: "已完成",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
  not_started: "未开始",
  unavailable: "不可用",
};

export function ExecutionView({
  connection,
  planningMode,
  executionReview,
  formRef,
}: {
  connection: WorkspaceConnectionView;
  planningMode: boolean;
  executionReview: boolean;
  formRef: Ref<ExecutionFormHandle>;
}) {
  const { state, events, stream, action, requestPending } = connection;
  const proposal = state?.execution.proposal;
  const disclosure = state?.executionDisclosure;
  const result = state?.execution.result;
  return (
    <>
      <ExecutionPermissions
        ref={formRef}
        visible={planningMode && executionReview}
        connection={connection}
      />
      {(disclosure || (planningMode && (proposal || result))) && (
        <Card className="section workflow-card">
          <h2>{disclosure ? "审核本次模型请求" : `实时执行 · ${stream}`}</h2>
          {planningMode && (
            <p className="muted">
              状态：{state?.execution.status ?? "未知"}
              。断线期间事件不回放；下方仅展示本次连接观察到的事件。
            </p>
          )}
          {disclosure && (
            <div className="chat-disclosure">
              <p className="muted">
                接收方：{disclosure.recipient}
                。以下是本次请求的完整消息与配置；每次发送均须单独同意。
              </p>
              <DisclosureView value={disclosure.request} />
              <div className="row">
                <Button
                  disabled={requestPending}
                  onClick={() =>
                    void action("execution.disclosure.allow", {
                      identity: disclosure.identity,
                    })
                  }
                >
                  同意本次发送
                </Button>
                <Button
                  variant="flat"
                  color="danger"
                  disabled={requestPending}
                  onClick={() =>
                    void action("execution.disclosure.deny", {
                      identity: disclosure.identity,
                    })
                  }
                >
                  拒绝本次发送
                </Button>
              </div>
            </div>
          )}
          {events.length > 0 && (
            <p className="muted">
              最近事件：{events[events.length - 1]?.stage} · {events[events.length - 1]?.status}{" "}
              {events[events.length - 1]?.reason ?? ""}
            </p>
          )}
          <details>
            <summary>查看实时事件及动作详情</summary>
            <pre className="data">
              {pretty({ events, actions: state?.execution.actions ?? [] })}
            </pre>
          </details>
        </Card>
      )}
      {result && (
        <Card className="section workflow-card">
          <h2>独立检查与评审报告</h2>
          <p className="muted">执行结果身份：{result.identity}</p>
          <p className="muted">候选副本：{result?.workspaceRoot ?? "尚未创建或不可用"}</p>
          <p className="muted">
            候选内容身份：
            {result?.evidence?.candidateIdentity ?? "未知或尚未冻结"}
          </p>
          <p className="muted">
            停止状态：{result?.status ?? "未执行"} · 原因：
            {result?.reason ?? "无或未知"}
          </p>
          <h3>独立检查</h3>
          {result.evidence?.checks.length ? (
            <ul>
              {result.evidence.checks.map((check) => (
                <li key={check.spec.id}>
                  {check.spec.id}：
                  {check.result.status === "passed"
                    ? "通过"
                    : check.result.status === "failed"
                      ? "失败"
                      : check.result.status}
                </li>
              ))}
            </ul>
          ) : (
            <p>未执行或不可用</p>
          )}
          <h3>评审结果</h3>
          <p>
            评审：
            {executionReviewStatuses[result.evidence?.reviewStatus ?? "unavailable"]}
            ；质量结论：
            {result.report?.quality === "unknown"
              ? "未知（不能据此强制通过）"
              : (result.report?.quality ?? "未知")}
          </p>
          <details>
            <summary>查看检查与评审证据</summary>
            <pre className="data">{pretty(result.evidence)}</pre>
          </details>
          <h3>原始现场与候选差异</h3>
          <p className="muted">
            {result?.report?.diff !== null && result?.report?.diff !== undefined
              ? "已获准在本地显示差异；未因此扩大模型披露。"
              : (result?.report?.diffUnavailable ?? "差异尚不可用")}
          </p>
          {state?.execution.diffAvailable && !state.execution.diffRevealed && (
            <Button
              variant="flat"
              onClick={() =>
                void action("report.reveal", {
                  identity: result.identity,
                  allowFullCandidateDiff: true,
                })
              }
            >
              允许本地显示完整差异
            </Button>
          )}
          <pre className="data">{result?.report?.diff ?? "未显示"}</pre>
        </Card>
      )}
    </>
  );
}
