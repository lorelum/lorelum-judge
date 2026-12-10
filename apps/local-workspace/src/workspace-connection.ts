import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ReviewTrace } from "./review-trace.js";
import { SubmittedTask, submitDisclosure, type TaskKind } from "./task-stop.js";
import type { ActionPayloads, WorkspaceAction } from "./workspace-actions.js";
import type { ActionResult, WorkflowEvent, WorkspaceState } from "./workspace-contract.js";

type Draft = { text: string };
export type Submission = { restore(): void };
export function clearSubmittedDraft(
  original: Draft,
  setDraft: (update: Draft | ((current: Draft) => Draft)) => void,
): Submission {
  const cleared = { text: "" };
  setDraft(cleared);
  return { restore: () => setDraft((current) => (current === cleared ? original : current)) };
}

type StopTarget = SubmittedTask | { kind: TaskKind | "execution"; identity: string };
type ConnectionView = {
  state?: WorkspaceState;
  confirmedAt: number;
  connectionIssue: "unavailable" | "denied" | "replaced" | null;
  pending: SubmittedTask | { kind: "execution"; identity: string } | null;
  requests: number;
  stopping: boolean;
  events: WorkflowEvent[];
  stream: string;
  error: string;
};

type Interaction = {
  canStart: boolean;
  poll: boolean;
  hostRunning: boolean;
  stopTarget: StopTarget | null;
  stopAction: StopTarget["kind"] | null;
  requestPending: boolean;
  executionRequested: string | null;
};

// Host runs survive reloads and belong to every tab. Only the unacknowledged click
// (and, therefore, an early Stop) belongs to this tab. A settings POST isn't a run.
export function workspaceInteraction({
  state,
  pending,
  requests,
  stopping,
  connectionIssue,
}: ConnectionView): Interaction {
  const runs = state?.activeRuns;
  const executing = state?.execution.status === "running" && state.execution.proposal;
  let observed: StopTarget | null = executing
    ? { kind: "execution", identity: executing.identity }
    : null;
  for (const kind of ["review", "planning", "chat"] as const) {
    const run = runs?.[kind];
    if (run && !observed) observed = { kind, identity: run.identity };
  }
  const stopTarget = connectionIssue
    ? null
    : !pending
      ? observed
      : pending instanceof SubmittedTask || (executing && executing.identity === pending.identity)
        ? pending
        : null;
  return {
    canStart:
      !!state &&
      !connectionIssue &&
      !requests &&
      !pending &&
      !observed &&
      !stopping &&
      state.reviewTest?.status !== "running",
    poll: !!(observed || pending || state?.reviewTest?.status === "running"),
    hostRunning: !connectionIssue && !!(observed || state?.reviewTest?.status === "running"),
    stopTarget,
    stopAction: stopTarget?.kind ?? null,
    requestPending: requests > 0,
    executionRequested: pending?.kind === "execution" ? pending.identity : null,
  };
}

const clientHeader = { "X-Local-Workspace": "1" };
const stateReadTimeoutMs = 5_000;
const streamDisconnected = "已断开，不回放缺失事件";
type Transport = (url: string, options: RequestInit) => Promise<Response>;

export class WorkspaceConnection {
  #view: ConnectionView = {
    confirmedAt: 0,
    connectionIssue: null,
    pending: null,
    requests: 0,
    stopping: false,
    events: [],
    stream: "未连接",
    error: "",
  };
  #listeners = new Set<() => void>();
  #token = "";
  #request = 0;
  #applied = 0;
  #signal?: AbortSignal;
  #sampling: Promise<void> | undefined;
  #queued = false;
  constructor(private readonly fetch: Transport = globalThis.fetch.bind(globalThis)) {}

  getView = () => this.#view;
  canSubmit = () => workspaceInteraction(this.#view).canStart;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  #update(change: Partial<ConnectionView>) {
    this.#view = { ...this.#view, ...change };
    for (const listener of this.#listeners) listener();
  }
  setError = (error: string) => this.#update({ error });
  #accept(state: WorkspaceState, request: number) {
    const current = this.#view.state;
    if (current && state.sessionId !== current.sessionId) {
      if (request >= this.#applied) this.#update({ connectionIssue: "replaced" });
      return false;
    }
    if (
      current &&
      (state.sequence < current.sequence ||
        (state.sequence === current.sequence && request < this.#applied))
    )
      return true; // Stale in-session responses do not roll back the accepted snapshot.
    this.#applied = request;
    const pending = this.#view.pending;
    if (pending instanceof SubmittedTask) pending.observe(state.activeRuns[pending.kind]);
    this.#update({ state, confirmedAt: Date.now(), connectionIssue: null });
    return true;
  }
  #headers() {
    return { ...clientHeader, "X-CSRF-Token": this.#token };
  }
  readTrace = async (id: string): Promise<ReviewTrace> => {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
      throw new Error("请输入完整的诊断 UUID。");
    const response = await this.fetch(`/api/review-traces/${id.toLowerCase()}`, {
      headers: this.#headers(),
      cache: "no-store",
      signal: AbortSignal.timeout(stateReadTimeoutMs),
    });
    if (response.status === 404) throw new Error("没有找到该诊断记录；它可能已过期或未保存。");
    if (!response.ok) throw new Error("暂时无法读取诊断记录。");
    const trace: ReviewTrace = await response.json();
    if (trace.id !== id.toLowerCase()) throw new Error("诊断 ID 不匹配。");
    return trace;
  };
  refresh() {
    if (!this.#signal || this.#signal.aborted) return Promise.resolve();
    this.#queued = true;
    this.#sampling ??= this.#drainSamples();
    return this.#sampling;
  }
  async #drainSamples() {
    try {
      while (this.#queued && this.#signal && !this.#signal.aborted) {
        const previous = this.#view.state;
        const signal = this.#signal;
        this.#queued = false;
        const request = ++this.#request;
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(stateReadTimeoutMs)]);
          const response = await this.fetch("/api/state", {
            headers: this.#headers(),
            signal: deadline,
            cache: "no-store",
          });
          if (response.status === 403 && !signal.aborted) {
            this.#update({ connectionIssue: "denied" });
            return;
          }
          if (!response.ok) throw new Error("状态不可用");
          const data: { state: WorkspaceState } = await response.json();
          deadline.throwIfAborted();
          this.#accept(data.state, request);
        } catch {
          // A failed sample must not discard an update received while it was in flight.
          if (!signal.aborted && this.#view.state === previous)
            this.#update({ connectionIssue: "unavailable" });
        }
      }
    } finally {
      this.#sampling = undefined;
      this.#queued = false;
    }
  }
  async connect(signal: AbortSignal) {
    // Poll and stream updates share the same bounded snapshot read.
    this.#signal = signal;
    this.#queued = false;
    try {
      const response = await this.fetch("/api/bootstrap", { headers: clientHeader, signal });
      if (!response.ok) throw new Error("无法连接本地宿主");
      const data: { token: string; state: WorkspaceState } = await response.json();
      if (signal.aborted) return;
      this.#token = data.token;
      this.#accept(data.state, 0);
    } catch (reason) {
      if (!signal.aborted) this.setError(reason instanceof Error ? reason.message : "连接失败");
      return;
    }
    try {
      const response = await this.fetch("/api/events", { headers: this.#headers(), signal });
      if (!response.ok || !response.body || signal.aborted) return;
      this.#update({ stream: "实时连接" });
      // Subscribe first; this sample closes the gap after bootstrap, including other tabs' actions.
      void this.refresh();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done || signal.aborted) break;
        pending += decoder.decode(chunk.value, { stream: true });
        let boundary = pending.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          if (frame.startsWith("data: ")) {
            const event: WorkflowEvent = JSON.parse(frame.slice(6));
            this.#update({ events: [...this.#view.events.slice(-199), event] });
            void this.refresh();
          }
          boundary = pending.indexOf("\n\n");
        }
      }
    } catch {
      // The stream has no replay; keep the last accepted snapshot.
    } finally {
      if (!signal.aborted) this.#update({ stream: streamDisconnected });
    }
  }

  action = async <K extends WorkspaceAction>(
    name: K,
    payload: ActionPayloads[K],
    task?: SubmittedTask,
    onError: (message: string) => void = this.setError,
  ): Promise<WorkspaceState | null> => {
    if (this.#view.connectionIssue) {
      onError("尚未确认原会话的状态，未发送操作。");
      return null;
    }
    const short = !task && name !== "execution.run";
    this.#update({ error: "", requests: this.#view.requests + Number(short) });
    let stateReceived = false;
    try {
      const request = ++this.#request;
      const response = await this.fetch(`/api/action/${name}`, {
        method: "POST",
        headers: { ...this.#headers(), "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (response.status === 403) this.#update({ connectionIssue: "denied" });
      if (!response.ok) throw new Error(`本地服务拒绝请求 (${response.status})`);
      const { result }: { result: ActionResult } = await response.json();
      stateReceived = true;
      if (!this.#accept(result.state, request)) return null;
      if (result.ok) return result.state;
      if (
        result.error.code === "no_active_planning" ||
        (name === "chat.send" &&
          result.state.chatTurns.some(
            (turn) => turn.id === task?.requestId && turn.status === "failed",
          ))
      )
        return null;
      let detail = result.error.message;
      if (result.error.code === "invalid_command" || result.error.code === "unavailable") {
        if (name === "model.configure")
          detail = "模型配置未保存。请检查 API Base URL 和模型名称；不要在地址或名称中包含密钥。";
        else if (name === "workspace.discover")
          detail =
            "未能打开项目。请确认路径指向已有提交的本机 Git 工作区，并用相对路径填写排除项。";
      }
      throw new Error(detail);
    } catch (reason) {
      // The POST may already have reached the host. Sample its state; never replay it.
      if (!stateReceived && !this.#view.connectionIssue) void this.refresh();
      if (!task?.stopRequested) onError(reason instanceof Error ? reason.message : "操作失败");
      return null;
    } finally {
      if (short) this.#update({ requests: this.#view.requests - 1 });
    }
  };
  beginTask = (kind: TaskKind, requestId: string) => {
    if (!this.canSubmit()) return null;
    const task = new SubmittedTask(kind, requestId);
    this.#update({ pending: task });
    return task;
  };
  beginDisclosure = (kind: "planning" | "chat", identity: string) => {
    if (!this.canSubmit()) return null;
    const click = submitDisclosure(kind, identity);
    this.#update({ pending: click.task });
    return click;
  };
  finishTask = (task: SubmittedTask) => {
    task.finish();
    if (this.#view.pending === task) this.#update({ pending: null });
  };
  sendChat = async (
    payload: ActionPayloads["chat.send"] & { turnId: string },
    submit: () => Submission,
  ) => {
    const task = this.beginTask("chat", payload.turnId);
    if (!task) return;
    const draft = submit();
    try {
      const state = await this.action("chat.send", payload, task);
      if (state?.chatTurns.find((turn) => turn.id === task.requestId)?.status !== "completed")
        draft.restore();
    } finally {
      this.finishTask(task);
    }
  };
  runExecution = async (identity: string) => {
    if (!this.canSubmit()) return;
    this.#update({ pending: { kind: "execution", identity } });
    try {
      await this.action("execution.run", { identity });
    } finally {
      this.#update({ pending: null });
    }
  };
  stop = async (target: StopTarget | null) => {
    if (!target || this.#view.stopping) return;
    this.#update({ stopping: true });
    try {
      const identity =
        target instanceof SubmittedTask
          ? await target.stop(this.#view.state?.activeRuns[target.kind])
          : target.identity;
      if (!identity) return;
      const { kind } = target;
      const name = kind === "planning" ? "planning.stop" : (`${kind}.cancel` as const);
      if (await this.action(name, { identity })) return kind;
    } finally {
      this.#update({ stopping: false });
    }
  };
}

export type WorkspaceConnectionView = Pick<
  WorkspaceConnection,
  | "action"
  | "readTrace"
  | "setError"
  | "canSubmit"
  | "beginTask"
  | "beginDisclosure"
  | "finishTask"
  | "sendChat"
  | "runExecution"
> &
  Omit<Interaction, "stopTarget" | "poll"> &
  Pick<ConnectionView, "stream" | "events" | "error" | "stopping" | "connectionIssue"> & {
    state: WorkspaceState | undefined;
    localTask: SubmittedTask | null;
    progressNow: number;
    stopTask(kind?: StopTarget["kind"]): Promise<StopTarget["kind"] | undefined>;
  };

export function useWorkspaceConnection(): WorkspaceConnectionView {
  const [connection] = useState(() => new WorkspaceConnection());
  const view = useSyncExternalStore(connection.subscribe, connection.getView);
  const policy = workspaceInteraction(view);
  useEffect(() => {
    const controller = new AbortController();
    void connection.connect(controller.signal);
    return () => controller.abort();
  }, [connection]);
  useEffect(() => {
    if (view.connectionIssue === "denied" || view.connectionIssue === "replaced") return;
    if (!policy.poll && view.stream !== streamDisconnected && !view.connectionIssue) return;
    const interval = window.setInterval(
      () => void connection.refresh(),
      policy.poll ? 1000 : stateReadTimeoutMs,
    );
    return () => window.clearInterval(interval);
  }, [connection, policy.poll, view.stream, view.connectionIssue]);
  const target = policy.stopTarget;
  const stopTask = useCallback(
    (kind?: TaskKind | "execution") =>
      connection.stop(!kind || kind === target?.kind ? target : null),
    [connection, target],
  );
  return {
    ...policy,
    state: view.state,
    events: view.events,
    stream: view.stream,
    error: view.error,
    stopping: view.stopping,
    localTask: view.pending instanceof SubmittedTask ? view.pending : null,
    progressNow: view.confirmedAt,
    connectionIssue: view.connectionIssue,
    stopTask,
    action: connection.action,
    readTrace: connection.readTrace,
    setError: connection.setError,
    canSubmit: connection.canSubmit,
    beginTask: connection.beginTask,
    beginDisclosure: connection.beginDisclosure,
    finishTask: connection.finishTask,
    sendChat: connection.sendChat,
    runExecution: connection.runExecution,
  };
}
