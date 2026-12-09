import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import { Input } from "@lorelum/lumen-ui/components/input";
import { Message } from "@lorelum/lumen-ui/pro/message";
import { PromptInput } from "@lorelum/lumen-ui/pro/prompt-input";
import { LumenProvider } from "@lorelum/lumen-ui/themes";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ActivitySnapshot } from "./activity.js";
import type { ChatSnapshot } from "./session.js";
import "./style.css";

const localHeader = { "X-Local-Workspace": "1" };
const activity = { chat: "等待模型回复", evaluation: "正在评价", suggestions: "正在生成修改建议" };
const callGroups = [
  ["github", "使用了 1 个工具 · GitHub API", "GitHub API 调用记录"],
  ["model", "模型调用", "模型调用记录"],
] as const;
const callStatuses = {
  running: "进行中",
  completed: "已返回",
  failed: "失败",
  cancelled: "已取消",
};

function CallDetails({ trace }: { trace: ActivitySnapshot }) {
  const { startedAt, endedAt, counts, calls } = trace;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (endedAt !== undefined) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [endedAt]);
  const elapsed = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1000));
  const stage = calls.some((call) => call.kind === "github" && call.status === "running")
    ? "读取 GitHub"
    : calls.some((call) => call.kind === "model" && call.status === "running")
      ? "等待模型回复"
      : "任务进行中";
  return (
    <section className="review-activity" aria-label="任务调用记录">
      <p>
        {endedAt === undefined ? stage : "任务结束"} · 用时 {elapsed} 秒
      </p>
      {endedAt !== undefined && counts.github + counts.model === 0 && (
        <p>未调用 GitHub API 或模型。</p>
      )}
      {callGroups.map(([kind, name, label]) => {
        const count = counts[kind];
        if (!count) return null;
        const group = calls.filter((call) => call.kind === kind);
        return (
          <details key={kind}>
            <summary>
              <strong>{name}</strong> · {count} 次
            </summary>
            {count > group.length && <p>保留了 {group.length} 条该类型的最近记录。</p>}
            <ol aria-label={label}>
              {group.map((call) => (
                <li key={call.id}>
                  <code>{call.label}</code>
                  <span>
                    {callStatuses[call.status]}
                    {call.httpStatus !== undefined && ` · HTTP ${call.httpStatus}`}
                    {call.durationMs !== undefined
                      ? ` · ${(call.durationMs / 1000).toFixed(1)} 秒`
                      : ` · ${Math.max(0, Math.floor((now - call.startedAt) / 1000))} 秒`}
                  </span>
                </li>
              ))}
            </ol>
          </details>
        );
      })}
    </section>
  );
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error("无法连接本地工作区。");
  return response.json();
}

function App() {
  const [state, setState] = useState<ChatSnapshot>();
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [modelError, setModelError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ text: "" });
  const [snippet, setSnippet] = useState(false);
  const [submitted, setSubmitted] = useState<{
    id: string;
    original: typeof draft;
    cleared: typeof draft;
  }>();
  const [endpoint, setEndpoint] = useState("");
  const [name, setName] = useState("");
  const modelDialog = useRef<HTMLDialogElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const lastMessageId = state?.turns.at(-1)?.id;

  useEffect(() => {
    const connection = new AbortController();
    const { signal } = connection;
    const update = (next: ChatSnapshot) =>
      setState((current) => (!current || next.revision >= current.revision ? next : current));
    async function connect() {
      const initial = await readJson<{ token: string; state: ChatSnapshot }>(
        await fetch("/api/bootstrap", { headers: localHeader, signal }),
      );
      update(initial.state);
      setToken(initial.token);
      const headers = { ...localHeader, "X-CSRF-Token": initial.token };
      const events = await fetch("/api/events", { headers, signal });
      if (!events.ok || !events.body) throw new Error("无法连接工作区状态流。");
      const reader = events.body.getReader();
      try {
        while (!(await reader.read()).done) {
          const { state: next } = await readJson<{ state: ChatSnapshot }>(
            await fetch("/api/state", { headers, signal }),
          );
          update(next);
        }
        if (!signal.aborted) throw new Error("连接已断开。刷新页面查看当前状态。");
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
    }
    void connect().catch((err: unknown) => {
      if (!signal.aborted) {
        setToken("");
        setError(err instanceof Error ? err.message : "本地连接失败。");
      }
    });
    return () => connection.abort();
  }, []);

  useEffect(() => {
    if (!lastMessageId) return;
    const area = messages.current;
    if (area) area.scrollTop = area.scrollHeight;
  }, [lastMessageId]);

  useEffect(() => {
    if (!submitted || state?.last?.id !== submitted.id) return;
    if (state.last.status === "cancelled")
      setDraft((current) => (current === submitted.cleared ? submitted.original : current));
    setSubmitted(undefined);
  }, [state?.last, submitted]);

  const send = useCallback(
    async (action: string, payload: object) => {
      setBusy(true);
      const reportError = action === "configure" ? setModelError : setError;
      reportError("");
      try {
        const { result } = await readJson<{
          result: { ok: true; id?: string } | { ok: false; error: string };
        }>(
          await fetch(`/api/action/${action}`, {
            method: "POST",
            headers: { ...localHeader, "X-CSRF-Token": token, "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );
        if (result.ok) return result;
        reportError(result.error);
      } catch (err) {
        reportError(err instanceof Error ? err.message : "本地请求失败。");
      } finally {
        setBusy(false);
      }
    },
    [token],
  );

  const running = state?.active;
  const preview = running?.preview;
  const taskId = running?.id;
  const stop = useCallback(() => {
    if (token && taskId && !busy) void send("stop", { id: taskId });
  }, [busy, send, taskId, token]);
  useEffect(() => {
    if (!taskId) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        modelDialog.current?.open
      )
        return;
      event.preventDefault();
      stop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stop, taskId]);

  const canStart = !!token && !!state?.model && !busy && !running;
  return (
    <LumenProvider>
      <div className="shell">
        <header className="hero">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              L
            </span>
            <div>
              <h1>Lorelum Judge</h1>
              <span className="brand-subtitle">本地代码评价</span>
            </div>
          </div>
          <span className="state" data-active={!!running}>
            <span className="state-dot" aria-hidden="true" />
            {token ? (running ? "任务运行中" : "就绪") : "未连接"}
          </span>
          <aside>
            <Button
              size="sm"
              variant="flat"
              type="button"
              disabled={!token}
              onClick={() => {
                setEndpoint(state?.model?.endpoint ?? "");
                setName(state?.model?.name ?? "");
                setModelError("");
                modelDialog.current?.showModal();
              }}
            >
              模型设置
            </Button>
          </aside>
        </header>
        <main className="chat-layout">
          <Card className="section conversation">
            {!state?.model && (
              <p className="notice model-notice">请先在模型设置中填写接收方和模型名称。</p>
            )}
            {error && (
              <p className="notice error" role="alert">
                {error}
              </p>
            )}
            <div className="messages" ref={messages} aria-live="polite">
              {!state?.turns.length && (
                <div className="empty-chat">
                  <h3>有什么可以帮你？</h3>
                </div>
              )}
              {state?.turns.map((turn) => {
                const trace = running?.id === turn.id ? running.activity : turn.activity;
                return (
                  <Message key={turn.id} from={turn.role} className={`chat-message ${turn.role}`}>
                    <Message.Header className="message-label">
                      {turn.role === "user" ? "你" : turn.label}
                    </Message.Header>
                    <Message.Content
                      variant={turn.role === "user" ? "bubble" : "plain"}
                      className="message-content"
                    >
                      {turn.text}
                    </Message.Content>
                    {trace && <CallDetails trace={trace} />}
                    {turn.report && (
                      <details className="result-panel">
                        <summary>查看完整报告</summary>
                        <p className="result-text">{turn.report}</p>
                        <Message.Actions>
                          <Message.Copy value={turn.report} />
                        </Message.Actions>
                      </details>
                    )}
                  </Message>
                );
              })}
            </div>
            {preview && (
              <section className="chat-disclosure" aria-label="审核本次模型请求">
                <h2>审核本次模型请求</h2>
                <p className="muted">
                  接收方：{preview.recipient} · 模型：{preview.config.model}
                </p>
                <pre className="data">{JSON.stringify(preview.messages, null, 2)}</pre>
                <div className="row">
                  <Button
                    type="button"
                    disabled={busy || !token}
                    onClick={() => void send("approve", { id: preview.id })}
                  >
                    同意本次发送
                  </Button>
                  <Button type="button" variant="flat" onClick={stop}>
                    拒绝并停止
                  </Button>
                </div>
              </section>
            )}
            <div className="composer">
              {running && !preview && (
                <p className="muted" role="status">
                  {activity[running.kind]}
                </p>
              )}
              <PromptInput
                variant="flat"
                className="prompt-surface"
                submitDisabled={!canStart || !draft.text.trim()}
                onSubmit={() => {
                  if (!canStart || !draft.text.trim()) return;
                  void send("submit", { text: draft.text, snippet }).then((result) => {
                    if (!result?.id) return;
                    const cleared = { text: "" };
                    setDraft((current) => (current === draft ? cleared : current));
                    setSubmitted({ id: result.id, original: draft, cleared });
                  });
                }}
              >
                <label className="prompt-label" htmlFor="conversation-message">
                  消息
                </label>
                <PromptInput.Textarea
                  id="conversation-message"
                  aria-label="消息"
                  value={draft.text}
                  onChange={(event) => setDraft({ text: event.target.value })}
                  placeholder="发送代码、公开 GitHub PR 链接，或进行普通对话"
                />
                <details>
                  <summary>代码输入选项</summary>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={snippet}
                      onChange={(event) => setSnippet(event.target.checked)}
                    />
                    整条消息是代码材料
                  </label>
                </details>
                <div className="composer-actions">
                  <div className="composer-recipient">
                    <strong>接收方：</strong>
                    {state?.model?.recipient ?? "尚未配置"}
                  </div>
                  {canStart && state?.canSuggest && (
                    <Button
                      type="button"
                      size="sm"
                      variant="flat"
                      onClick={() => void send("suggest", {})}
                    >
                      生成修改建议
                    </Button>
                  )}
                  <PromptInput.Submit aria-label="发送" size="sm">
                    发送
                  </PromptInput.Submit>
                  {running && (
                    <Button
                      type="button"
                      variant="flat"
                      color="danger"
                      aria-keyshortcuts="Escape"
                      onClick={stop}
                    >
                      取消生成
                    </Button>
                  )}
                </div>
              </PromptInput>
            </div>
          </Card>
        </main>
        <dialog className="settings-dialog" ref={modelDialog} aria-labelledby="model-title">
          <div className="settings-heading">
            <h2 id="model-title">模型设置</h2>
            <Button
              type="button"
              size="sm"
              variant="flat"
              onClick={() => modelDialog.current?.close()}
            >
              关闭
            </Button>
          </div>
          <form
            className="section"
            onSubmit={(event) => {
              event.preventDefault();
              void send("configure", { endpoint, model: name }).then((result) => {
                if (result?.ok) modelDialog.current?.close();
              });
            }}
          >
            <label className="field">
              OpenAI-compatible 地址
              <Input
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
                required
              />
            </label>
            <label className="field">
              模型名称
              <Input value={name} onChange={(event) => setName(event.target.value)} required />
            </label>
            <p className="muted">
              如需 API 密钥，在启动环境设置 `LORELUM_MODEL_API_KEY`。启动凭据只发往对应地址。
            </p>
            {modelError && (
              <p className="notice error" role="alert">
                {modelError}
              </p>
            )}
            <div className="row">
              <Button type="submit" disabled={busy || !!running || !token}>
                保存配置
              </Button>
            </div>
          </form>
        </dialog>
      </div>
    </LumenProvider>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
