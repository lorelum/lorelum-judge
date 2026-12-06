import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ChatSnapshot } from "./session.js";

const localHeader = { "X-Local-Workspace": "1" };
const activity = { chat: "等待模型回复", evaluation: "正在评价", suggestions: "正在生成修改建议" };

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
  const [draft, setDraft] = useState("");
  const [snippet, setSnippet] = useState(false);
  const [submitted, setSubmitted] = useState<{ id: string; text: string }>();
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
    if (state.last.status === "completed" || state.last.status === "partial")
      setDraft((current) => (current === submitted.text ? "" : current));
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
          <button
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
          </button>
        </aside>
      </header>
      <main className="chat-layout">
        <section className="section conversation" aria-label="对话">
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
            {state?.turns.map((turn) => (
              <article key={turn.id} className={`chat-message ${turn.role}`}>
                <header className="message-label">
                  {turn.role === "user" ? "你" : turn.label}
                </header>
                <p className="message-content">{turn.text}</p>
                {turn.report && (
                  <details className="result-panel">
                    <summary>查看完整报告</summary>
                    <p className="result-text">{turn.report}</p>
                    <button
                      type="button"
                      onClick={async (event) => {
                        const button = event.currentTarget;
                        try {
                          await navigator.clipboard.writeText(turn.report ?? "");
                          button.textContent = "已复制";
                        } catch {
                          button.textContent = "复制失败";
                        }
                      }}
                    >
                      复制报告
                    </button>
                  </details>
                )}
              </article>
            ))}
          </div>
          {preview && (
            <section className="chat-disclosure" aria-label="审核本次模型请求">
              <h2>审核本次模型请求</h2>
              <p className="muted">
                接收方：{preview.recipient} · 模型：{preview.config.model}
              </p>
              <pre className="data">{JSON.stringify(preview.messages, null, 2)}</pre>
              <div className="row">
                <button
                  type="button"
                  disabled={busy || !token}
                  onClick={() => void send("approve", { id: preview.id })}
                >
                  同意本次发送
                </button>
                <button type="button" onClick={stop}>
                  拒绝并停止
                </button>
              </div>
            </section>
          )}
          <div className="composer">
            {running && !preview && (
              <p className="muted" role="status">
                {activity[running.kind]}
              </p>
            )}
            <form
              className="prompt-surface"
              onSubmit={(event) => {
                event.preventDefault();
                if (!canStart || !draft.trim()) return;
                void send("submit", { text: draft, snippet }).then((result) => {
                  if (result?.id) setSubmitted({ id: result.id, text: draft });
                });
              }}
            >
              <label className="prompt-label" htmlFor="conversation-message">
                消息
              </label>
              <textarea
                id="conversation-message"
                rows={3}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Enter" ||
                    event.shiftKey ||
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  )
                    return;
                  event.preventDefault();
                  if (!event.repeat) event.currentTarget.form?.requestSubmit();
                }}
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
                  <button type="button" onClick={() => void send("suggest", {})}>
                    生成修改建议
                  </button>
                )}
                <button type="submit" disabled={!canStart || !draft.trim()}>
                  发送
                </button>
                {running && (
                  <button
                    type="button"
                    className="danger"
                    aria-keyshortcuts="Escape"
                    onClick={stop}
                  >
                    取消生成
                  </button>
                )}
              </div>
            </form>
          </div>
        </section>
      </main>
      <dialog className="settings-dialog" ref={modelDialog} aria-labelledby="model-title">
        <div className="settings-heading">
          <h2 id="model-title">模型设置</h2>
          <button type="button" onClick={() => modelDialog.current?.close()}>
            关闭
          </button>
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
            <input
              type="url"
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
              required
            />
          </label>
          <label className="field">
            模型名称
            <input value={name} onChange={(event) => setName(event.target.value)} required />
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
            <button type="submit" disabled={busy || !!running || !token}>
              保存配置
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
