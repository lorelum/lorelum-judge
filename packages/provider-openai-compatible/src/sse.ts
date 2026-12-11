/** Decode SSE framing, not chat semantics. An unterminated event is never dispatched. */
export async function* readEventStream(
  first: string,
  rest: AsyncIterator<string>,
): AsyncGenerator<{ event: string; data: string }> {
  const newline = /[\r\n]/g;
  let linePrefix = "";
  let afterCR = false;
  let event = "";
  const data: string[] = [];
  let text = first;
  for (;;) {
    let start: number = afterCR && text.startsWith("\n") ? 1 : 0;
    afterCR = false;
    newline.lastIndex = start;
    for (let match = newline.exec(text); match; match = newline.exec(text)) {
      const line = linePrefix + text.slice(start, match.index);
      linePrefix = "";
      start = match.index + 1;
      if (match[0] === "\r") {
        if (text[start] === "\n") start++;
        else afterCR = start === text.length;
      }
      newline.lastIndex = start;
      if (line === "") {
        if (data.length || event === "error") yield { event, data: data.join("\n") };
        data.length = 0;
        event = "";
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      if (field !== "event" && field !== "data") continue;
      const value = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
      if (field === "event") event = value;
      else data.push(value);
    }
    linePrefix += text.slice(start);
    const part = await rest.next();
    if (part.done) return;
    text = part.value;
  }
}
