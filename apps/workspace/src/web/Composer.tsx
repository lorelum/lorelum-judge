import { type KeyboardEvent, useMemo, useState } from "react";
import { detectPrTag, type PublicWorkspaceState, type ReviewTier } from "./api.js";

interface ComposerProps {
  readonly state: PublicWorkspaceState;
  readonly onSubmit: (text: string, tier: ReviewTier) => Promise<void>;
}

export function Composer({ state, onSubmit }: ComposerProps) {
  const [text, setText] = useState("");
  const [tier, setTier] = useState<ReviewTier>("standard");
  const [submitting, setSubmitting] = useState(false);

  const detectedPr = useMemo(() => detectPrTag(text), [text]);
  const disabled = !state.model.configured || state.busy || submitting;
  const canSend = !disabled && text.trim().length > 0;

  const triggerSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    // 发送后立刻清空输入框并直接开审，绝不弹窗二次确认
    setText("");
    setSubmitting(true);
    try {
      await onSubmit(trimmed, tier);
    } catch {
      // 发送失败时恢复用户输入方便修正
      setText(trimmed);
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void triggerSend();
    }
  };

  return (
    <footer className="composer-dock">
      <div className="composer-inner">
        {detectedPr && (
          <div className="pr-detect-bar">
            <span>
              已识别公开 PR：<strong className="mono">{detectedPr}</strong>
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span>审查方式：</span>
              <fieldset className="tier-toggle" aria-label="审查档位">
                <button
                  type="button"
                  className={`tier-btn ${tier === "standard" ? "active" : ""}`}
                  onClick={() => setTier("standard")}
                >
                  标准审查（默认）
                </button>
                <button
                  type="button"
                  className={`tier-btn ${tier === "fast" ? "active" : ""}`}
                  onClick={() => setTier("fast")}
                >
                  快速速览
                </button>
              </fieldset>
            </div>
          </div>
        )}

        <div className="composer-box">
          <textarea
            className="composer-textarea"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={!state.model.configured}
            placeholder={
              !state.model.configured
                ? "请先点击右上角「模型设置」配置模型后再发送…"
                : state.canFollowUp
                  ? "可针对当前报告继续追问，或粘贴新的公开 GitHub PR 链接开始新一轮审查…"
                  : "粘贴公开 GitHub PR 链接（可附带排查方向，例如：帮我看并发问题 https://github.com/owner/repo/pull/123）…"
            }
          />
          <div className="composer-footer">
            <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {state.model.configured
                ? `${state.model.model} · 接收方：${state.model.endpoint}`
                : "未配置模型"}
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!canSend}
              onClick={() => void triggerSend()}
            >
              {state.busy ? "执行中…" : "发送"}
            </button>
          </div>
        </div>
      </div>
    </footer>
  );
}
