import type { ModelMessage } from "../model/client.js";
import type { DeveloperReport, PrSnapshot } from "../types.js";
import { formatDeveloperReportMarkdown } from "./report.js";
import type { PlannedTheme } from "./themes.js";

const MAX_PR_BODY_CHARS = 1_500;

const REVIEW_SYSTEM_PROMPT = `你是一名严谨的资深软件工程师，正在对一个固定版本的 GitHub PR 片段做静态代码审查。

请严格遵守以下规则：
1. 只报告有明确代码证据支撑的真实工程问题：逻辑错误、边界崩溃、并发竞态、状态/缓存失效、安全与信任边界漏洞、破坏公开契约、真实失败路径缺少错误处理等。
2. 严禁为了凑数编造低价值意见（如命名偏好、格式风格、空想的防御性检查）。如果本组代码没有确凿问题，issues 必须返回空数组 []。
3. 严禁臆测未展示文件的实现。如果某处风险依赖 PR 之外未展示的代码或发布约定才能确定，请放入 authorDecisions（待作者确认），不要写成已确认的代码问题。
4. 每一条 issue 必须引用下方代码中明确给出的文件路径与行号：
   - 以 "N<数字>:" 标出的行对应 side = "new"（PR head 侧）；
   - 以 "O<数字>:" 标出的行对应 side = "old"（merge-base 旧侧）；
   - startLine 与 endLine 必须落在下方实际展示的连续可见行区间内，禁止编造未展示的行号。
5. 归因（attribution）定义：
   - "introduced"：本次 PR 新引入的问题；
   - "amplified"：原有隐患但本次改动放大了影响或触发概率；
   - "pre_existing"：变更前即存在且位于本次可见上下文中的明确缺陷；
   - "undetermined"：仅凭当前片段无法判断引入时机。
6. 只输出一个严格合法的 JSON 对象，不要附加任何解释文字或额外代码块，格式必须为：
{
  "summary": "1-2句直白中文概括本组审查结论",
  "issues": [
    {
      "severity": "high" | "medium" | "low",
      "title": "简短清晰的问题标题（中文）",
      "attribution": "introduced" | "amplified" | "pre_existing" | "undetermined",
      "locations": [
        { "path": "精确相对路径", "side": "new" | "old", "startLine": 10, "endLine": 25 }
      ],
      "condition": "具体在什么条件或输入下会触发",
      "impact": "会造成什么真实后果",
      "direction": "具体可落地的修改方向"
    }
  ],
  "authorDecisions": [
    {
      "question": "需要作者确认的具体问题（仅在代码无法自证时填写）",
      "reason": "为什么需要确认（引用关联文件或逻辑边界）"
    }
  ]
}`;

export interface BuildThemePromptOptions {
  readonly focus?: string;
}

/**
 * 估算单主题发送给模型时的固定提示词与元信息字符开销（系统提示 + PR 标题/说明 + focus + 文件清单头），
 * 供主题规划器把真实编译后的总消息字符控制在预算以内。
 */
export function estimateThemePromptOverheadChars(snapshot: PrSnapshot, focus?: string): number {
  const trimmedBody = snapshot.body.trim();
  const bodyLen = Math.min(trimmedBody.length, MAX_PR_BODY_CHARS) + 40;
  const focusLen = focus?.trim() ? focus.trim().length + 96 : 0;
  const headerLen = snapshot.owner.length + snapshot.repo.length + snapshot.title.length + 220;
  return REVIEW_SYSTEM_PROMPT.length + bodyLen + focusLen + headerLen;
}

/**
 * 为单个审查主题构造直白、有界、严格要求行号落点的模型消息。
 * 若用户提出了明确的排查方向（focus），完整保留并置于最显眼位置。
 */
export function buildThemeReviewMessages(
  snapshot: PrSnapshot,
  theme: PlannedTheme,
  options: BuildThemePromptOptions = {},
): readonly ModelMessage[] {
  const shortBase = snapshot.baseSha.slice(0, 7);
  const shortHead = snapshot.headSha.slice(0, 7);
  const trimmedFocus = options.focus?.trim();
  const trimmedBody = snapshot.body.trim();
  const clippedBody =
    trimmedBody.length > MAX_PR_BODY_CHARS
      ? `${trimmedBody.slice(0, MAX_PR_BODY_CHARS)}\n…（PR 说明已按长度上限截断）`
      : trimmedBody;

  const parts: string[] = [
    `PR：${snapshot.owner}/${snapshot.repo}#${snapshot.number} — ${snapshot.title}`,
    `固定版本范围：${shortBase} → ${shortHead}`,
    `当前审查主题：${theme.title}（共 ${theme.slices.length} 个文件）`,
  ];

  if (trimmedFocus) {
    parts.push(
      `\n【用户明确要求重点排查】\n${trimmedFocus}\n请在常规质量把关之外，务必针对上述关注点逐一核查并在结论或问题中给出明确回应。`,
    );
  }

  if (clippedBody) {
    parts.push(`\n【PR 说明】\n${clippedBody}`);
  }

  parts.push(
    `\n【本主题可见文件清单】\n${theme.slices.map((s) => `- ${s.path} (${s.status})`).join("\n")}`,
  );
  parts.push("\n【固定版本代码片段】");
  for (const slice of theme.slices) {
    parts.push(slice.renderedText);
  }

  return [
    { role: "system", content: REVIEW_SYSTEM_PROMPT },
    { role: "user", content: parts.join("\n\n") },
  ];
}

const FOLLOW_UP_SYSTEM_PROMPT = `你正在回答开发者针对刚刚完成的固定版本 PR 审查报告提出的追问。

请严格遵守以下边界：
1. 只能基于下方提供的固定版本审查报告内容作答，绝不要假装你运行了测试、拉取了新提交或读取了用户本机磁盘文件。
2. 如果用户问及报告中未覆盖的文件、行号或运行时行为，请直白说明“当前固定版本报告未包含该部分源码/验证信息”，不要凭空编造。
3. 回答要简洁、直白、面向开发者，直接切中问题并引用报告中对应的文件与行号。`;

/**
 * 构造审后追问消息：仅携带当前固定版本报告与当前会话追问历史，绝不串台其他 PR 或本机磁盘。
 */
export function buildFollowUpMessages(
  report: DeveloperReport,
  question: string,
  history: readonly ModelMessage[] = [],
): readonly ModelMessage[] {
  const reportText = formatDeveloperReportMarkdown(report);
  const safeHistory = history.filter((m) => m.role === "user" || m.role === "assistant").slice(-8);

  return [
    {
      role: "system",
      content: `${FOLLOW_UP_SYSTEM_PROMPT}\n\n【当前固定版本 PR 审查报告】\n${reportText}`,
    },
    ...safeHistory,
    { role: "user", content: question.trim() },
  ];
}
