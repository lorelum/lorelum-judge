import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchBootstrap,
  type PublicWorkspaceState,
  type ReviewTier,
  resumeInterruptedRun,
  sendMessage,
  stopCurrentRun,
} from "./api.js";
import { Composer } from "./Composer.js";
import { DiagnosticsDrawer } from "./DiagnosticsDrawer.js";
import { MarkdownText } from "./MarkdownText.js";
import { ModelSettings } from "./ModelSettings.js";
import { PrProgressCard } from "./PrProgressCard.js";
import { PrReportView } from "./PrReportView.js";

export function App() {
  const [state, setState] = useState<PublicWorkspaceState | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);

  const reportAnchorRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const prevStatusRef = useRef<string | undefined>(undefined);
  const prevMsgCountRef = useRef<number>(0);

  useEffect(() => {
    let closed = false;
    let source: EventSource | null = null;

    const connect = async () => {
      try {
        const boot = await fetchBootstrap();
        if (closed) return;
        setState(boot.state);
        setBootError(null);

        let openedOnce = false;
        source = new EventSource("/api/events");
        source.onopen = () => {
          if (closed) return;
          if (!openedOnce) {
            openedOnce = true;
            return;
          }
          // 本地服务重启后 SSE 自动重连时，同步刷新同源 CSRF 令牌与最新状态
          void fetchBootstrap()
            .then((refreshed) => {
              if (!closed) setState(refreshed.state);
            })
            .catch(() => {
              /* 下一次主动操作仍会自动兜底刷新 */
            });
        };
        source.addEventListener("state", (ev) => {
          if (closed) return;
          try {
            const parsed = JSON.parse((ev as MessageEvent<string>).data) as PublicWorkspaceState;
            setState(parsed);
          } catch {
            /* 忽略畸形帧 */
          }
        });
      } catch (err) {
        if (!closed) {
          setBootError(err instanceof Error ? err.message : "无法连接到本机工作区服务");
        }
      }
    };

    const onPageShow = (ev: PageTransitionEvent) => {
      if (ev.persisted && !closed) {
        void fetchBootstrap()
          .then((refreshed) => {
            if (!closed) setState(refreshed.state);
          })
          .catch(() => {});
      }
    };
    window.addEventListener("pageshow", onPageShow);
    void connect();
    return () => {
      closed = true;
      window.removeEventListener("pageshow", onPageShow);
      source?.close();
    };
  }, []);

  // 审查进入完成或部分完成时自动定位到报告开头（保持单一主滚动区无遮挡）
  const activeRunStatus = state?.activeRun?.status;
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = activeRunStatus;
    if (
      (activeRunStatus === "completed" || activeRunStatus === "partial") &&
      prev !== activeRunStatus
    ) {
      reportAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [activeRunStatus]);

  // 追问新增消息时自动滚动到最新回复位置
  const msgCount = state?.messages.length ?? 0;
  useEffect(() => {
    const prev = prevMsgCountRef.current;
    prevMsgCountRef.current = msgCount;
    if (msgCount > prev && prev > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [msgCount]);

  const handleStop = useCallback(async () => {
    setActionError(null);
    try {
      const res = await stopCurrentRun();
      setState(res.state);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "停止失败");
    }
  }, []);

  // 全局 Esc 快捷键：运行中立刻停止
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (settingsOpen) setSettingsOpen(false);
        else if (diagOpen) setDiagOpen(false);
        else if (state?.busy) void handleStop();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen, diagOpen, state?.busy, handleStop]);

  const handleSend = async (text: string, tier: ReviewTier) => {
    setActionError(null);
    try {
      const res = await sendMessage(text, tier);
      setState(res.state);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "发送失败");
      throw err;
    }
  };

  const handleResume = async () => {
    setActionError(null);
    try {
      const res = await resumeInterruptedRun({
        ...(state?.activeRun?.runId ? { runId: state.activeRun.runId } : {}),
        ...(state?.activeRun?.tier ? { tier: state.activeRun.tier } : {}),
      });
      setState(res.state);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "继续失败");
    }
  };

  const handleRetryPr = async () => {
    const run = state?.activeRun;
    if (!run?.pullUrl) return;
    setActionError(null);
    const prompt = run.focus ? `${run.focus} ${run.pullUrl}` : run.pullUrl;
    try {
      const res = await sendMessage(prompt, run.tier);
      setState(res.state);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "重新发起审查失败");
    }
  };

  if (bootError) {
    return (
      <div className="app-shell">
        <main className="main-scroll">
          <div className="main-container">
            <div className="banner banner-error">{bootError}</div>
          </div>
        </main>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="app-shell">
        <main className="main-scroll">
          <div className="main-container">
            <div className="empty-hero">
              <p>正在连接本机工作区…</p>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const activeRun = state.activeRun;
  // 追问消息：过滤掉发 PR 链接的首条消息，避免与进度卡重复，仅展示追问问答
  const followUpMessages = activeRun
    ? state.messages.filter(
        (m, idx) => !(idx === 0 && m.runId === activeRun.runId && m.role === "user"),
      )
    : state.messages;

  return (
    <div className="app-shell">
      {/* 顶栏 */}
      <header className="topbar">
        <div className="topbar-brand">
          <span className="brand-mark">L</span>
          <span>Lorelum Judge · 本地工作区</span>
        </div>

        <div className="topbar-status">
          <span className="status-pill">
            <span
              className={`status-dot ${
                !state.model.configured ? "warn" : state.busy ? "busy" : "ready"
              }`}
            />
            {state.model.configured
              ? `${state.model.model} · ${state.busy ? "审查中" : "就绪"}`
              : "未配置模型"}
          </span>
          {state.model.configured && !state.github.configured && (
            <span className="status-sub">GitHub 匿名访问（每小时限 60 次）</span>
          )}
        </div>

        <div className="topbar-actions">
          <button type="button" className="btn btn-sm" onClick={() => setSettingsOpen(true)}>
            模型设置
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setDiagOpen(true)}>
            诊断
          </button>
        </div>
      </header>

      {/* 单一主滚动区 */}
      <main className="main-scroll">
        <div className="main-container">
          {!state.model.configured && (
            <div className="banner">
              <span>尚未配置模型服务，请先完成模型配置后即可粘贴公开 GitHub PR 链接直接审查。</span>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setSettingsOpen(true)}
              >
                前往模型设置
              </button>
            </div>
          )}

          {actionError && <div className="banner banner-error">{actionError}</div>}

          {!activeRun && state.model.configured && (
            <section className="empty-hero">
              <h2>粘贴公开 GitHub PR 链接，直接开始审查</h2>
              <p>
                无需二次确认；系统会先以零模型方式锁定固定版本并按模块聚合审查主题，随后逐组流式输出经行号硬校验的四层开发者报告。
              </p>
            </section>
          )}

          {activeRun && (
            <>
              <PrProgressCard run={activeRun} busy={state.busy} onStop={() => void handleStop()} />
              <div ref={reportAnchorRef}>
                <PrReportView
                  run={activeRun}
                  busy={state.busy}
                  configured={state.model.configured}
                  {...(state.cooldownUntilMs !== undefined
                    ? { cooldownUntilMs: state.cooldownUntilMs }
                    : {})}
                  onResume={() => void handleResume()}
                  onRetryPr={() => void handleRetryPr()}
                />
              </div>
            </>
          )}

          {followUpMessages.length > 0 && (
            <section className="chat-thread" aria-label="审后追问">
              <h3 className="section-heading">审后追问</h3>
              {followUpMessages.map((msg) => (
                <div key={msg.id} className={`chat-bubble ${msg.role}`}>
                  {msg.role === "assistant" ? <MarkdownText text={msg.text} /> : msg.text}
                </div>
              ))}
              <div ref={chatEndRef} />
            </section>
          )}
        </div>
      </main>

      {/* 固定底部输入区 */}
      <Composer state={state} onSubmit={handleSend} />

      {settingsOpen && (
        <ModelSettings
          state={state}
          onSaved={(next) => setState(next)}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {diagOpen && (
        <DiagnosticsDrawer
          state={state}
          onStateUpdate={(next) => setState(next)}
          onClose={() => setDiagOpen(false)}
        />
      )}
    </div>
  );
}
