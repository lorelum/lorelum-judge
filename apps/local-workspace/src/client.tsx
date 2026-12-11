import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import { LumenProvider } from "@lorelum/lumen-ui/themes";
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChatComposer, ChatTranscript, useConversationHistory } from "./chat-view.js";
import type { ExecutionFormHandle } from "./execution-permissions.js";
import { ExecutionView } from "./execution-view.js";
import {
  NewPlanButton,
  PlanningView,
  SelectedConflictsHint,
  usePlanning,
} from "./planning-view.js";
import { useWorkspaceConnection } from "./workspace-connection.js";
import { ModelSettings, ProjectSettings } from "./workspace-settings.js";
import "./style.css";

function App() {
  const connection = useWorkspaceConnection();
  const { state, error, hostRunning } = connection;
  const [settings, setSettings] = useState<"model" | "project" | null>(null);
  const [planningMode, setPlanningMode] = useState(false);
  const [executionReview, setExecutionReview] = useState(false);
  const executionForm = useRef<ExecutionFormHandle>(null);
  const history = useConversationHistory(state);
  function reviewExecution(visible: boolean) {
    setExecutionReview(visible);
    if (visible && !state?.workspace) setSettings("project");
  }
  const planning = usePlanning(connection, planningMode, history, reviewExecution);

  return (
    <LumenProvider>
      <div className="shell">
        <header className="hero">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              L
            </div>
            <div>
              <h1>Lorelum Judge</h1>
              <span className="brand-subtitle">本地工作区</span>
            </div>
          </div>
          <span className="state" data-active={hostRunning}>
            <span className="state-dot" />
            {connection.connectionIssue
              ? "状态未知"
              : state
                ? hostRunning
                  ? "任务运行中"
                  : "就绪"
                : "正在连接"}
          </span>
          <aside aria-label="工作区设置">
            <Button size="sm" variant="flat" onClick={() => setSettings("model")}>
              模型设置
            </Button>
            <ModelSettings
              connection={connection}
              open={settings === "model"}
              onClose={() => setSettings(null)}
              onOfflineSelected={(path) => executionForm.current?.selectOfflineTarget(path)}
            />
            {planningMode && executionReview && state?.workspace && (
              <Button size="sm" variant="flat" onClick={() => setSettings("project")}>
                项目设置
              </Button>
            )}
            <ProjectSettings
              connection={connection}
              available={planningMode}
              open={settings === "project"}
              onClose={() => {
                setSettings(null);
                if (!state?.workspace) setExecutionReview(false);
              }}
              onDiscovered={() => executionForm.current?.clearProjectPaths()}
            />
          </aside>
        </header>
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        {connection.connectionIssue && (
          <p role="status" className="notice">
            {connection.connectionIssue === "replaced"
              ? "本地服务已更换会话。"
              : connection.connectionIssue === "denied"
                ? "本页的会话凭据已失效。"
                : "暂时无法确认原会话状态。"}
            最后确认于 {new Date(connection.progressNow).toLocaleTimeString()}
            ，计时停在该时刻，后续进展未知。 本页不会自动重新提交。可保留此页和草稿，
            <a href="/" target="_blank" rel="noreferrer">
              在新标签页查看工作区
            </a>
            。
          </p>
        )}
        <main>
          <Card className="section conversation">
            <div className="conversation-heading">
              <div className="conversation-mode">
                <Button
                  size="sm"
                  aria-pressed={!planningMode}
                  variant={planningMode ? "flat" : "solid"}
                  onClick={() => setPlanningMode(false)}
                >
                  对话
                </Button>
                <Button
                  size="sm"
                  aria-pressed={planningMode}
                  variant={planningMode ? "solid" : "flat"}
                  onClick={() => setPlanningMode(true)}
                >
                  修改计划与执行
                </Button>
              </div>
              {planningMode && <NewPlanButton connection={connection} planning={planning} />}
            </div>
            {planningMode && <SelectedConflictsHint planning={planning} />}
            {!state?.model && <p className="notice model-notice">请先在模型设置中选择模型。</p>}
            <ChatTranscript history={history} planningMode={planningMode} connection={connection} />
            {planningMode && (
              <PlanningView
                connection={connection}
                controls={planning}
                appendMessage={history.appendMessage}
                onExecutionReview={reviewExecution}
              />
            )}
            <ExecutionView
              connection={connection}
              planningMode={planningMode}
              executionReview={executionReview}
              formRef={executionForm}
            />
            <ChatComposer
              connection={connection}
              history={history}
              planning={planningMode ? planning : null}
            />
          </Card>
        </main>
      </div>
    </LumenProvider>
  );
}

const element = document.getElementById("root");
if (!element) throw new Error("Missing application root");
createRoot(element).render(<App />);
