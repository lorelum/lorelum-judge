import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import { Input } from "@lorelum/lumen-ui/components/input";
import { Textarea } from "@lorelum/lumen-ui/components/textarea";
import { useEffect, useRef, useState } from "react";
import { DisclosureView } from "./disclosure-view.js";
import { REVIEW_TEST_CODE, REVIEW_TEST_TIMEOUT_MS } from "./review-test-sample.js";
import type { ReviewTrace } from "./review-trace.js";
import type { SubmittedTask } from "./task-stop.js";
import { CopyReportText, TurnDiagnostic } from "./turn-details.js";
import type { ActionPayloads, WorkspaceAction } from "./workspace-actions.js";
import type { WorkspaceConnectionView } from "./workspace-connection.js";
import { formLines } from "./workspace-inventory.js";

type DialogProps = {
  open: boolean;
  onClose: () => void;
  connection: WorkspaceConnectionView;
};

function useSettingsDialog({ open, onClose, connection }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else if (dialog.current?.open) dialog.current.close();
  }, [open]);

  function action<K extends WorkspaceAction>(
    name: K,
    payload: ActionPayloads[K],
    task?: SubmittedTask,
  ) {
    const target = dialog.current?.open ? dialog.current : null;
    return connection.action(name, payload, task, (message) => {
      if (target?.open) setError(message);
      else connection.setError(message);
    });
  }
  function close() {
    setError("");
    onClose();
  }
  return { dialog, error, action, close };
}

const connectionTestMessages: ActionPayloads["chat.preview"]["messages"] = [
  { role: "user", content: "连接检查：请回复“连接成功”。" },
];

function SavedTraceLookup({ connection }: { connection: WorkspaceConnectionView }) {
  const [id, setId] = useState("");
  const [trace, setTrace] = useState<ReviewTrace | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  return (
    <details className="section">
      <summary>按诊断 ID 读取已保存的记录</summary>
      <p>仅查看本地宿主保存的检查点，不会恢复对话、重新提交材料或调用模型。</p>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (loading || !id.trim()) return;
          setError("");
          setTrace(null);
          setLoading(true);
          try {
            setTrace(await connection.readTrace(id.trim()));
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : "无法读取诊断记录。");
          } finally {
            setLoading(false);
          }
        }}
      >
        <label className="field">
          诊断 ID（UUID）
          <Input
            value={id}
            disabled={loading}
            autoComplete="off"
            onChange={(event) => {
              setId(event.target.value);
              setError("");
              setTrace(null);
            }}
          />
        </label>
        <Button type="submit" disabled={!connection.state || loading || !id.trim()}>
          {loading ? "正在读取…" : "读取诊断记录"}
        </Button>
      </form>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      {trace && <TurnDiagnostic trace={trace} />}
    </details>
  );
}

export function ModelSettings(
  props: DialogProps & {
    onOfflineSelected: (path: string) => void;
  },
) {
  const { connection, onOfflineSelected } = props;
  const { state, requestPending, canStart, beginDisclosure, finishTask, stopping, stopTask } =
    connection;
  const { dialog, error, action, close } = useSettingsDialog(props);
  const [endpoint, setEndpoint] = useState("");
  const [modelName, setModelName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [offlineTarget, setOfflineTarget] = useState("");
  const [offlineReplacement, setOfflineReplacement] = useState("");
  const [offlineCheck, setOfflineCheck] = useState("独立检查修改后的文件");
  const [testResult, setTestResult] = useState<{
    selectionId: string | undefined;
    status: "completed" | "failed" | "cancelled";
  } | null>(null);
  const testRequest = useRef<string | null>(null);
  const testing = !!connection.localTask && connection.localTask.requestId === testRequest.current;
  const chatDisclosure = state?.chatDisclosure;
  const reviewTest = state?.reviewTest;
  const selectionId = state?.model?.selectionId;
  const reviewTestText =
    reviewTest &&
    [
      `评价自检：${{ running: "进行中", passed: "通过", failed: "失败", timed_out: "超时" }[reviewTest.status]}`,
      `模型：${reviewTest.model}`,
      `阶段：${reviewTest.stage === "formal" ? "正式评价" : "结果校验"}`,
      `耗时：${(reviewTest.elapsedMs / 1000).toFixed(1)} 秒`,
      reviewTest.message,
    ].join("\n");
  const previewMatches =
    !!chatDisclosure &&
    JSON.stringify(chatDisclosure.request.messages) === JSON.stringify(connectionTestMessages);

  async function consentAndRunConnectionTest() {
    if (!chatDisclosure || !previewMatches) return;
    const { identity } = chatDisclosure;
    const request = JSON.stringify(chatDisclosure.request);
    const selectionId = state?.model?.selectionId;
    const submission = beginDisclosure("chat", identity);
    if (!submission) return;
    const { task, approval } = submission;
    testRequest.current = task.requestId;
    try {
      const authorized = await action("chat.authorize", approval, task);
      if (!authorized) return;
      if (
        !authorized.chatDisclosure?.authorized ||
        authorized.chatDisclosure.identity !== identity ||
        JSON.stringify(authorized.chatDisclosure.request) !== request
      ) {
        connection.setError("连接检查的请求已变化，请重新预览并授权。");
        return;
      }
      if (task.stopRequested) {
        await action("chat.dismissPreview", approval);
        setTestResult({ selectionId, status: "cancelled" });
        return;
      }
      const result = await action("chat.generate", approval, task);
      setTestResult({
        selectionId,
        status:
          result?.chat?.status === "completed"
            ? "completed"
            : task.stopRequested
              ? "cancelled"
              : "failed",
      });
    } finally {
      finishTask(task);
    }
  }

  function dismissChatPreview() {
    if (chatDisclosure) void action("chat.dismissPreview", { identity: chatDisclosure.identity });
  }
  return (
    <dialog
      ref={dialog}
      className="settings-dialog"
      aria-labelledby="model-title"
      onClose={() => {
        close();
        setApiKey("");
      }}
    >
      <div className="settings-heading">
        <h2 id="model-title">模型设置</h2>
        <span>
          {state?.model?.mode === "configured"
            ? `当前：${state.model.config?.model ?? "已配置"}`
            : state?.model?.mode === "offline"
              ? "离线演示"
              : "未配置"}
        </span>
        <Button size="sm" variant="flat" onClick={() => dialog.current?.close()}>
          关闭
        </Button>
      </div>
      <Card className="section">
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        <label className="field">
          OpenAI-compatible API Base URL
          <Input
            value={endpoint}
            onChange={(event) => setEndpoint(event.target.value)}
            placeholder="https://api.example.com/v1"
          />
        </label>
        <p className="muted">
          保留服务商要求的路径前缀（如 /v1）；应用会自动追加 /chat/completions。
        </p>
        <label className="field">
          模型名称
          <Input value={modelName} onChange={(event) => setModelName(event.target.value)} />
        </label>
        <label className="field">
          API 密钥（可留空，仅保存在宿主内存）
          <Input
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </label>
        <Button
          disabled={
            !state ||
            requestPending ||
            testing ||
            reviewTest?.status === "running" ||
            !endpoint.trim() ||
            !modelName.trim()
          }
          onClick={() => {
            const credential = apiKey;
            setApiKey("");
            void action("model.configure", {
              endpoint: endpoint.trim(),
              model: modelName.trim(),
              apiKey: credential,
            });
          }}
        >
          保存并选择模型
        </Button>
        <Button
          variant="flat"
          disabled={!canStart || state?.model?.mode !== "configured"}
          onClick={() => {
            setTestResult(null);
            void action("chat.preview", { messages: connectionTestMessages });
          }}
        >
          预览连接检查
        </Button>
        {chatDisclosure && (
          <div className="chat-disclosure">
            <h3>连接检查预览</h3>
            {previewMatches ? (
              <>
                <p className="muted">接收方：{chatDisclosure.recipient}</p>
                <DisclosureView value={chatDisclosure.request} />
                <div className="row">
                  <Button disabled={!canStart} onClick={() => void consentAndRunConnectionTest()}>
                    同意并检查
                  </Button>
                  <Button
                    variant="flat"
                    disabled={requestPending || testing}
                    onClick={dismissChatPreview}
                  >
                    取消检查
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p className="muted">这不是固定测试消息，请取消并重新预览。</p>
                <Button
                  variant="flat"
                  disabled={requestPending || testing}
                  onClick={dismissChatPreview}
                >
                  取消旧请求
                </Button>
              </>
            )}
          </div>
        )}
        {testing && (
          <div className="row">
            <span className="muted" role="status">
              正在检查连接…
            </span>
            <Button
              variant="flat"
              color="danger"
              disabled={stopping}
              onClick={() => void stopTask("chat")}
            >
              取消连接检查
            </Button>
          </div>
        )}
        {testResult && testResult.selectionId === state?.model?.selectionId && (
          <p role="status" className={testResult.status === "failed" ? "notice error" : "muted"}>
            {testResult.status === "completed"
              ? "连接检查完成，模型服务已响应。"
              : testResult.status === "cancelled"
                ? "已取消连接检查。"
                : "连接检查未完成。请检查模型设置后重试。"}
          </p>
        )}
        <Button
          variant="flat"
          onClick={() => void action("model.configured", {})}
          disabled={requestPending || reviewTest?.status === "running"}
        >
          使用宿主配置的模型
        </Button>
        <details>
          <summary>离线演示（不调用真实模型）</summary>
          <p className="muted">
            仅用于可重复验收：将指定文件替换为以下完整文本，不理解自然语言，不代表真实模型效果。执行仍需审核计划和权限。
          </p>
          <label className="field">
            目标文件相对路径
            <Textarea
              rows={1}
              value={offlineTarget}
              onChange={(event) => setOfflineTarget(event.target.value)}
            />
          </label>
          <label className="field">
            替换后的完整文本
            <Textarea
              value={offlineReplacement}
              onChange={(event) => setOfflineReplacement(event.target.value)}
            />
          </label>
          <label className="field">
            检查说明
            <Input value={offlineCheck} onChange={(event) => setOfflineCheck(event.target.value)} />
          </label>
          <Button
            variant="flat"
            disabled={requestPending || reviewTest?.status === "running" || !offlineTarget}
            onClick={() => {
              void action("model.offline", {
                targetPath: offlineTarget,
                replacement: offlineReplacement,
                checkDescription: offlineCheck,
              }).then((result) => {
                if (result) onOfflineSelected(offlineTarget);
              });
            }}
          >
            选择离线演示
          </Button>
        </details>
      </Card>
      <section className="section" aria-labelledby="review-test-title">
        <h3 id="review-test-title">评价自检</h3>
        <p>
          检查所选模型能否完成一次正式评价。点击运行即授权将以下固定公开示例和 Judge
          内置评价指令发送给所选模型一次， 限时 {REVIEW_TEST_TIMEOUT_MS / 1000}{" "}
          秒，不发送对话、草稿、PR 或工作区文件。
        </p>
        {selectionId ? (
          <p>
            模型：{state?.model?.config?.model} · 接收方：{state?.model?.recipient}
          </p>
        ) : (
          <p>请先选择要检查的真实模型。</p>
        )}
        <pre className="result-text">
          <code>{REVIEW_TEST_CODE}</code>
        </pre>
        <Button
          disabled={!canStart || !selectionId}
          onClick={() => {
            if (selectionId && connection.canSubmit())
              void action("model.reviewTest", { selectionId });
          }}
        >
          运行评价自检
        </Button>
        {reviewTestText && (
          <>
            <pre role="status" className="result-text">
              {reviewTestText}
            </pre>
            <CopyReportText text={reviewTestText} label="复制自检诊断" />
          </>
        )}
      </section>
      <SavedTraceLookup connection={connection} />
    </dialog>
  );
}

export function ProjectSettings(
  props: DialogProps & { available: boolean; onDiscovered: () => void },
) {
  const { state, requestPending } = props.connection;
  const { dialog, error, action, close } = useSettingsDialog(props);
  const [root, setRoot] = useState("");
  const [excluded, setExcluded] = useState("");
  async function discover() {
    const result = await action("workspace.discover", {
      root,
      exclusions: formLines(excluded).map((path) => ({ path, reason: "用户排除" })),
    });
    if (result) {
      props.onDiscovered();
      dialog.current?.close();
    }
  }
  if (!props.available) return null;
  return (
    <dialog
      ref={dialog}
      className="settings-dialog"
      aria-labelledby="project-title"
      onClose={close}
    >
      <div className="settings-heading">
        <h2 id="project-title">项目设置</h2>
        <Button size="sm" variant="flat" onClick={() => dialog.current?.close()}>
          关闭
        </Button>
      </div>
      <Card className="section">
        <h2>项目文件夹</h2>
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        {state?.workspace && <p className="muted">更换项目会清除当前执行准备。</p>}
        <p className="notice">
          发现会列出 Git
          已跟踪、未跟踪和忽略文件的路径。请先排除凭据、密钥及其他敏感文件；发现不会发送内容给模型。
        </p>
        <label className="field">
          项目路径（支持 WSL 路径及 Windows 盘符路径）
          <Textarea
            rows={1}
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            placeholder="例如 E:\project 或 /home/user/project"
          />
        </label>
        <details>
          <summary>排除敏感文件（选择项目前设置）</summary>
          <label className="field">
            排除相对路径（每行一个，保留首尾空白；不支持含换行符的路径）
            <Textarea
              value={excluded}
              onChange={(event) => setExcluded(event.target.value)}
              placeholder=".env"
            />
          </label>
        </details>
        <Button disabled={!state || requestPending || !root} onClick={() => void discover()}>
          选择项目
        </Button>
        {state?.workspace && (
          <p className="muted">
            已选择：
            <code className="path-literal">{JSON.stringify(state.workspace.root)}</code>
          </p>
        )}
      </Card>
    </dialog>
  );
}
