import { Button } from "@lorelum/lumen-ui/components/button";
import { Message } from "@lorelum/lumen-ui/pro/message";
import { PromptInput } from "@lorelum/lumen-ui/pro/prompt-input";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { prEvidenceBudget } from "./review-profile.js";
import { ReviewResults, reviewRequest, useSubmitReview } from "./review-view.js";
import { TurnActivity } from "./turn-details.js";
import {
  clearSubmittedDraft,
  type Submission,
  type WorkspaceConnectionView,
} from "./workspace-connection.js";
import type {
  ChatMessage,
  OrdinaryTurn,
  ReviewTurn,
  WorkspaceState,
} from "./workspace-contract.js";

type ConversationMessage = ChatMessage & {
  label?: string;
  turnId?: string;
  at: number;
};

export interface ConversationHistory {
  conversation: readonly ConversationMessage[];
  turns: ReadonlyMap<string, OrdinaryTurn | ReviewTurn>;
  appendMessage(role: ChatMessage["role"], content: string, label?: string): void;
  startConversationScope(): void;
  scopedHistory(): ChatMessage[];
}

function ChatResult({ turn, now }: { turn: OrdinaryTurn; now: number }) {
  const reply =
    turn.reply ??
    (turn.status === "failed"
      ? "模型请求失败。"
      : turn.status === "cancelled"
        ? "已取消本次对话。"
        : "");
  return (
    <>
      <TurnActivity progress={turn.progress} now={now} />
      {reply && (
        <Message
          from={turn.status === "completed" ? "assistant" : "system"}
          className="chat-message assistant"
        >
          <Message.Header className="message-label">
            {turn.status === "completed" ? "模型回复" : "对话状态"}
          </Message.Header>
          <Message.Content variant="plain" className="message-content">
            {reply}
          </Message.Content>
          {turn.status === "completed" && (
            <Message.Actions>
              <Message.Copy value={reply} />
            </Message.Actions>
          )}
        </Message>
      )}
    </>
  );
}

export function useConversationHistory(state: WorkspaceState | undefined): ConversationHistory {
  const [localMessages, setLocalMessages] = useState<ConversationMessage[]>([]);
  const appendMessage = useCallback(
    (role: ChatMessage["role"], content: string, label?: string) => {
      const message = { role, content, at: Date.now(), ...(label ? { label } : {}) };
      setLocalMessages((messages) => [...messages, message]);
    },
    [],
  );
  const beforeConversationScope = useRef(new Set<string | ConversationMessage>());
  const turns = useMemo(() => {
    const retained = [...(state?.chatTurns ?? []), ...(state?.reviewTurns ?? [])];
    return new Map(retained.map((turn) => [turn.id, turn]));
  }, [state?.chatTurns, state?.reviewTurns]);
  const conversation = useMemo(() => {
    // The tab owns planning messages and notices, not copies of retained host turns.
    const messages = [...localMessages];
    for (const turn of turns.values())
      messages.push({
        role: "user",
        content: turn.userText,
        turnId: turn.id,
        at: turn.progress.startedAt,
      });
    return messages.sort((a, b) => a.at - b.at);
  }, [localMessages, turns]);
  function startConversationScope() {
    beforeConversationScope.current = new Set(
      conversation.map((message) => message.turnId ?? message),
    );
  }

  function scopedHistory() {
    return conversation
      .filter(
        (message) =>
          message.role === "user" &&
          !beforeConversationScope.current.has(message.turnId ?? message),
      )
      .flatMap(({ role, content, turnId }): ChatMessage[] => {
        const turn = turnId && turns.get(turnId);
        const reply = turn && "reply" in turn && turn.status === "completed" && turn.reply;
        return reply
          ? [
              { role, content },
              { role: "assistant", content: reply },
            ]
          : [{ role, content }];
      });
  }

  return { conversation, turns, appendMessage, startConversationScope, scopedHistory };
}

export function ChatTranscript({
  history: { conversation, turns },
  planningMode,
  connection,
}: {
  history: ConversationHistory;
  planningMode: boolean;
  connection: WorkspaceConnectionView;
}) {
  const messagesRef = useRef<HTMLDivElement>(null);
  const last = conversation.at(-1)?.turnId;
  const lastTurn = last && turns.get(last);
  const lastStatus =
    lastTurn &&
    ("kind" in lastTurn
      ? `${lastTurn.evaluation?.status}:${lastTurn.suggestions?.status}`
      : lastTurn.status);
  const scrollTarget = conversation.length ? `${conversation.length}:${lastStatus ?? ""}` : "";
  useEffect(() => {
    const container = messagesRef.current;
    if (container && scrollTarget) container.scrollTop = container.scrollHeight;
  }, [scrollTarget]);
  return (
    <div
      className={`messages${conversation.length ? " has-messages" : ""}`}
      aria-live="polite"
      ref={messagesRef}
    >
      {conversation.length === 0 && (
        <div className="empty-chat">
          <h3>{planningMode ? "想怎么改？" : "有什么可以帮你？"}</h3>
        </div>
      )}
      {conversation.map((message, index) => {
        const turn = message.turnId && turns.get(message.turnId);
        if (message.turnId && !turn) return null;
        return (
          <div key={message.turnId ?? index}>
            <Message
              from={message.role === "assistant" && !message.label ? "system" : message.role}
              className={`chat-message ${message.role}`}
            >
              <Message.Header className="message-label">
                {message.role === "user" ? "你" : (message.label ?? "界面提示")}
              </Message.Header>
              <Message.Content
                variant={message.role === "user" ? "bubble" : "plain"}
                className="message-content"
              >
                {message.content}
              </Message.Content>
              {message.role === "assistant" && message.label && (
                <Message.Actions>
                  <Message.Copy value={message.content} />
                </Message.Actions>
              )}
            </Message>
            {turn &&
              ("kind" in turn ? (
                <ReviewResults turn={turn} connection={connection} planningMode={planningMode} />
              ) : (
                <ChatResult turn={turn} now={connection.progressNow} />
              ))}
          </div>
        );
      })}
    </div>
  );
}

export function ChatComposer({
  connection,
  history: { appendMessage, startConversationScope },
  planning,
}: {
  connection: WorkspaceConnectionView;
  history: ConversationHistory;
  planning: {
    placeholder: string;
    startPlanning(text: string, submit: () => Submission): Promise<void>;
  } | null;
}) {
  const { state, canSubmit, canStart, setError, stopAction, stopping } = connection;
  const [draft, setDraft] = useState({ text: "" });
  const conversationInput = draft.text;
  const [wholeSnippet, setWholeSnippet] = useState(false);
  const [fastReview, setFastReview] = useState(false);
  const supportsFastReview = state?.model?.mode === "configured" && state.model.fastReviewAvailable;
  const activeDraft = useRef<Submission | null>(null);
  useEffect(() => {
    if (connection.connectionIssue) activeDraft.current?.restore();
  }, [connection.connectionIssue]);
  const submitReview = useSubmitReview(connection, startConversationScope);

  async function sendConversation(shortcut?: "suggestions") {
    const text = shortcut ? "生成修改建议" : conversationInput.trim();
    if (!canSubmit() || !text || !state) return;
    const clearDraft = () => {
      const submission = clearSubmittedDraft(draft, setDraft);
      activeDraft.current = submission;
      return submission;
    };
    if (planning) {
      await planning.startPlanning(text, () => {
        appendMessage("user", text);
        return clearDraft();
      });
      activeDraft.current = null;
      return;
    }
    const intent = reviewRequest(
      shortcut ? text : conversationInput,
      wholeSnippet && !shortcut,
      state.evaluation?.identity,
      supportsFastReview ? (fastReview ? "fast" : "standard") : undefined,
    );
    if (intent.kind === "error") {
      setError(intent.message);
      return;
    }
    if (state.model?.mode !== "configured" || !state.model.selectionId) {
      setError("请先在模型设置中选择模型。");
      return;
    }
    const { selectionId } = state.model;
    const turnId = crypto.randomUUID();
    if (intent.kind === "chat") {
      await connection.sendChat(
        {
          turnId,
          selectionId,
          messages: [{ role: "user", content: text }],
          includeRetainedContext: true,
        },
        clearDraft,
      );
      activeDraft.current = null;
      return;
    }
    await submitReview(intent, { turnId, selectionId, userText: text }, clearDraft);
    activeDraft.current = null;
  }

  const stop = connection.stopTask;
  const stopTask = useCallback(async () => {
    if ((await stop()) === "planning") appendMessage("assistant", "已停止规划。");
  }, [stop, appendMessage]);
  useEffect(() => {
    if (!stopAction) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
      )
        return;
      event.preventDefault();
      void stopTask();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stopAction, stopTask]);
  const canSend = canStart && !!conversationInput.trim();

  return (
    <div className="composer">
      <PromptInput
        variant="flat"
        className="prompt-surface"
        submitDisabled={!canSend}
        onSubmit={() => void sendConversation()}
      >
        <label className="prompt-label" htmlFor="conversation-message">
          消息
        </label>
        <PromptInput.Textarea
          id="conversation-message"
          aria-label="消息"
          value={conversationInput}
          onChange={(event) => setDraft({ text: event.target.value })}
          placeholder={planning?.placeholder ?? "例如：评价这段代码，并给出修改建议"}
        />
        {!planning && (
          <details>
            <summary>代码输入选项</summary>
            <label className="check">
              <input
                type="checkbox"
                checked={wholeSnippet}
                onChange={(event) => setWholeSnippet(event.target.checked)}
              />
              整条消息是代码材料
            </label>
            {supportsFastReview && (
              <>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={fastReview}
                    onChange={(event) => setFastReview(event.target.checked)}
                  />
                  快速评价（优先审查关键片段）
                </label>
                <p>
                  快速档关闭深度思考，只抽查关键片段。标准档使用服务方默认推理设置，优先覆盖完整变更。
                </p>
              </>
            )}
          </details>
        )}
        {!planning &&
          !wholeSnippet &&
          /github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(conversationInput) && (
            <p className="muted">
              {supportsFastReview && fastReview ? "快速抽查" : "标准 PR 审查"}：最多发送{" "}
              {prEvidenceBudget[
                supportsFastReview && fastReview ? "fast" : "standard"
              ].toLocaleString("en-US")}{" "}
              个字符的固定版本证据，按实际内容使用。大 PR 会增加模型输入和用时。
            </p>
          )}
        <div className="composer-actions">
          <div className="composer-recipient">
            <strong>接收方：</strong>
            {state?.model?.mode === "offline"
              ? "离线演示（不会发送到外部）"
              : (state?.model?.recipient ?? "尚未配置")}
          </div>
          {!planning && canStart && !conversationInput && state?.evaluation?.identity && (
            <Button
              type="button"
              size="sm"
              variant="flat"
              onClick={() => void sendConversation("suggestions")}
            >
              生成修改建议
            </Button>
          )}
          {stopAction ? (
            <div className="task-control">
              <Button
                type="button"
                size="sm"
                variant="flat"
                color="danger"
                aria-keyshortcuts="Escape"
                disabled={stopping}
                onClick={() => void stopTask()}
              >
                {stopping ? "正在停止…" : "停止"}
              </Button>
              <kbd>Esc</kbd>
            </div>
          ) : (
            <PromptInput.Submit aria-label={planning ? "提交计划意见" : "发送"} size="sm">
              {planning ? "提交计划意见" : "发送"}
            </PromptInput.Submit>
          )}
        </div>
      </PromptInput>
    </div>
  );
}
