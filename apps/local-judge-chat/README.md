# 本地代码评价

在同一个对话中评价代码片段或公开 GitHub PR，并基于当前评价生成修改建议。页面直接调用 `main` 的 `evaluateCode` 和 `generateCodeSuggestions`。报告可展开、复制。对话结果随当前宿主进程保留，重启后清空。

```sh
bun install --frozen-lockfile
cd apps/local-judge-chat
bun run prepare:lumen
bun install --frozen-lockfile
bun run build
bun run start
```

从仓库根目录开始。根目录安装公开核心依赖。应用复用 LumenUI 的主题、消息、输入框和按钮，准备步骤需要读取固定版本的 `lorelum/lumen-ui`。在应用目录运行 `bun run validate`，可检查应用、运行宿主测试并构建页面。

宿主仅监听 `127.0.0.1`，启动时打印地址。可用 `LORELUM_WORKSPACE_PORT` 固定端口。

对话回合下方可展开查看实际的 GitHub API 和模型调用，包括路径或阶段、状态及耗时。调用记录在任务结束后仍挂在原回合，最多保留每回合最近 100 条明细；未批准的模型请求不计入调用次数。GitHub API 的 HTTP 状态只表示该次请求的返回情况，不代表材料已完整取得或评价通过。

在模型设置填写 OpenAI-compatible 地址和模型名称。也可在启动环境设置 `LORELUM_MODEL_ENDPOINT` 和 `LORELUM_MODEL_NAME`。需要鉴权时同时配置 `LORELUM_MODEL_API_KEY`，宿主只对该接收地址添加认证头。为防止误粘贴，宿主拒绝包含原样启动密钥的输入和待发送消息，并在展示结果时隐藏原样密钥。每次请求会展示完整消息、模型和实际接收地址，由用户逐次批准。Esc 可取消请求并保留输入。

宿主接受发送后，原文留在对话中，输入框立即清空。取消时，原文只会回填到未再编辑的输入框；如果已经输入了新草稿，则保留新草稿。提交未被宿主接受时，输入框不清空。

发送带代码围栏的消息、公开 GitHub PR 链接，或在代码输入选项中选择将整条消息作为代码。当前评价有具体问题时，点击「生成修改建议」。普通对话的上下文也会在发送前完整展示。
