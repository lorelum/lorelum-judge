import type { ReactNode } from "react";

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(text);
  let idx = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={`${keyPrefix}-c-${idx++}`} className="inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={`${keyPrefix}-b-${idx++}`}>{token.slice(2, -2)}</strong>);
    }
    lastIndex = match.index + token.length;
    match = tokenRe.exec(text);
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

/** 轻量行内 Markdown 渲染（支持 `code` 与 **加粗**），用于报告问题字段与待确认事项 */
export function InlineMarkdown({ text }: { readonly text: string }) {
  return <>{renderInline(text, "inline")}</>;
}

/**
 * 零外部依赖、纯 React 元素（无 dangerouslySetInnerHTML）的轻量 Markdown 渲染器，
 * 用于审后追问回复，支持标题、段落、有序/无序列表、行内加粗/代码和围栏代码块。
 */
export function MarkdownText({ text }: { readonly text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 围栏代码块
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={`code-${blockIdx++}`} className="code-block">
          {codeLines.join("\n")}
        </pre>,
      );
      continue;
    }

    // 标题
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[1]) {
      const id = `h-${blockIdx++}`;
      blocks.push(
        <h4 key={id} className="md-heading">
          {renderInline(headingMatch[1], id)}
        </h4>,
      );
      i++;
      continue;
    }

    // 无序列表
    if (/^[-*]\s+/.test(trimmed)) {
      const items: ReactNode[] = [];
      const listId = `ul-${blockIdx++}`;
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        const itemText = (lines[i] ?? "").trim().replace(/^[-*]\s+/, "");
        const itemId = `${listId}-${items.length}`;
        items.push(<li key={itemId}>{renderInline(itemText, itemId)}</li>);
        i++;
      }
      blocks.push(
        <ul key={listId} className="md-list">
          {items}
        </ul>,
      );
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: ReactNode[] = [];
      const listId = `ol-${blockIdx++}`;
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        const itemText = (lines[i] ?? "").trim().replace(/^\d+\.\s+/, "");
        const itemId = `${listId}-${items.length}`;
        items.push(<li key={itemId}>{renderInline(itemText, itemId)}</li>);
        i++;
      }
      blocks.push(
        <ol key={listId} className="md-list">
          {items}
        </ol>,
      );
      continue;
    }

    // 普通段落
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (
        !cur ||
        cur.startsWith("```") ||
        /^#{1,4}\s+/.test(cur) ||
        /^[-*]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(lines[i] ?? "");
      i++;
    }
    const paraId = `p-${blockIdx++}`;
    blocks.push(
      <p key={paraId} className="md-para">
        {renderInline(paraLines.join("\n"), paraId)}
      </p>,
    );
  }

  return <div className="md-content">{blocks}</div>;
}
