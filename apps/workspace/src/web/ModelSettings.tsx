import { type FormEvent, useState } from "react";
import {
  type GitHubAuthSource,
  type ModelReasoningEffort,
  type ModelThinkingMode,
  type ModelWireApi,
  type PublicWorkspaceState,
  saveGitHubSettings,
  saveModelSettings,
} from "./api.js";

interface ModelSettingsProps {
  readonly state: PublicWorkspaceState;
  readonly onSaved: (next: PublicWorkspaceState) => void;
  readonly onClose: () => void;
}

export function ModelSettings({ state, onSaved, onClose }: ModelSettingsProps) {
  const [endpoint, setEndpoint] = useState(state.model.endpoint);
  const [model, setModel] = useState(state.model.model);
  const [wireApi, setWireApi] = useState<ModelWireApi>(state.model.wireApi);
  const [thinkingMode, setThinkingMode] = useState<ModelThinkingMode>(state.model.thinkingMode);
  const [reasoningEffort, setReasoningEffort] = useState<string>(state.model.reasoningEffort ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);

  const [ghSource, setGhSource] = useState<GitHubAuthSource>(state.github.source);
  const [ghToken, setGhToken] = useState("");

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const modelRes = await saveModelSettings({
        endpoint,
        model,
        wireApi,
        thinkingMode,
        ...(reasoningEffort ? { reasoningEffort: reasoningEffort as ModelReasoningEffort } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        clearApiKey,
      });

      const ghChanged = ghSource !== state.github.source || ghToken.trim().length > 0;
      const finalState = ghChanged
        ? (
            await saveGitHubSettings({
              source: ghSource,
              ...(ghSource === "manual" && ghToken.trim() ? { token: ghToken.trim() } : {}),
            })
          ).state
        : modelRes.state;

      onSaved(finalState);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="backdrop" role="dialog" aria-modal="true" aria-label="模型与访问设置">
      <div className="modal">
        <div className="card-header">
          <h3 className="pr-title">模型设置</h3>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>
        <form className="card-body form-grid" onSubmit={(e) => void handleSubmit(e)}>
          {error && <div className="banner banner-error">{error}</div>}

          <div className="field">
            <label htmlFor="ms-endpoint">模型服务端点（Base URL）</label>
            <input
              id="ms-endpoint"
              type="url"
              required
              placeholder="https://api.example.com/v1"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
            />
            <span className="field-hint">
              切换新端点时，原端点的内存密钥会自动清空，防止跨接收方泄露。
            </span>
          </div>

          <div className="field">
            <label htmlFor="ms-model">模型名称</label>
            <input
              id="ms-model"
              type="text"
              required
              placeholder="例如 deepseek-v4.1-flash / qwen4-max"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <div className="field">
              <label htmlFor="ms-wire">接口协议</label>
              <select
                id="ms-wire"
                value={wireApi}
                onChange={(e) => setWireApi(e.target.value as ModelWireApi)}
              >
                <option value="chat_completions">Chat Completions (/chat/completions)</option>
                <option value="responses">Responses API (/responses)</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="ms-thinking">思考模式（独立于审查档位）</label>
              <select
                id="ms-thinking"
                value={thinkingMode}
                onChange={(e) => setThinkingMode(e.target.value as ModelThinkingMode)}
              >
                <option value="default">默认（沿用服务商设置）</option>
                <option value="disabled">关闭深度思考（disabled）</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label htmlFor="ms-effort">可选推理强度（仅支持 reasoning.effort 的模型生效）</label>
            <select
              id="ms-effort"
              value={reasoningEffort}
              onChange={(e) => setReasoningEffort(e.target.value)}
            >
              <option value="">不指定（使用默认）</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="ms-key">
              API 密钥（仅驻留本机进程内存，绝不落盘）
              {state.model.hasApiKey && !clearApiKey && (
                <span className="badge badge-no_blocking" style={{ marginLeft: 8 }}>
                  已保存在内存
                </span>
              )}
            </label>
            <input
              id="ms-key"
              type="password"
              autoComplete="off"
              placeholder={
                state.model.hasApiKey
                  ? "留空保持当前内存密钥不变，或输入新密钥覆盖"
                  : "输入 API Key（可留空）"
              }
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                if (e.target.value) setClearApiKey(false);
              }}
            />
            {state.model.hasApiKey && (
              <label
                style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 400 }}
              >
                <input
                  type="checkbox"
                  checked={clearApiKey}
                  onChange={(e) => setClearApiKey(e.target.checked)}
                />
                清除当前内存密钥
              </label>
            )}
          </div>

          <hr style={{ border: "none", borderTop: "1px solid var(--border)", margin: "4px 0" }} />

          <div className="field">
            <label htmlFor="ms-gh-source">公开 GitHub PR 读取方式</label>
            <select
              id="ms-gh-source"
              value={ghSource}
              onChange={(e) => setGhSource(e.target.value as GitHubAuthSource)}
            >
              <option value="none">匿名访问（每小时限 60 次，公开 PR 可直接审）</option>
              <option value="gh-cli">按需复用本机 gh 登录态（仅存当次内存，5000 次/时）</option>
              <option value="manual">手动填写只读 GitHub Token（仅存进程内存）</option>
            </select>
          </div>

          {ghSource === "manual" && (
            <div className="field">
              <label htmlFor="ms-gh-token">GitHub Token（仅内存）</label>
              <input
                id="ms-gh-token"
                type="password"
                autoComplete="off"
                placeholder="ghp_...（仅在内存中保存）"
                value={ghToken}
                onChange={(e) => setGhToken(e.target.value)}
              />
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? "保存中…" : "保存配置"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
