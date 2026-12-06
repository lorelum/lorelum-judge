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

从仓库根目录执行以上命令。第一次安装只准备核心包，供页面宿主引用；在应用目录的第二次安装只使用应用锁文件。`prepare:lumen` 需要读取固定版本的 `lorelum/lumen-ui`，但仓库根目录的安装和验证不需要该访问权限。在应用目录执行 `bun run validate` 可运行页面的格式检查、类型检查、宿主测试和构建。

宿主仅监听 `127.0.0.1`，启动时打印地址。可用 `LORELUM_WORKSPACE_PORT` 固定端口。

在模型设置填写 OpenAI-compatible 地址和模型名称。也可在启动环境设置 `LORELUM_MODEL_ENDPOINT` 和 `LORELUM_MODEL_NAME`。需要鉴权时同时配置 `LORELUM_MODEL_API_KEY`，宿主只在原地址的模型请求中使用。每次请求会展示完整消息、模型和实际接收地址，由用户逐次批准。Esc 可取消请求并保留输入。

发送带代码围栏的消息、公开 GitHub PR 链接，或在代码输入选项中选择将整条消息作为代码。当前评价有具体问题时，点击「生成修改建议」或在对话里要求基于当前评价生成建议。普通对话的上下文也会在发送前完整展示。
