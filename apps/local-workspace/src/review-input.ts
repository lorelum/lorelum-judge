// Match the raw token: URL.pathname would already have resolved "." and "..".
const pullRequestUrl =
  /^https:\/\/github\.com\/(?!\.{1,2}\/)([\w.-]+)\/(?!\.{1,2}\/)([\w.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|changes|commits|checks|conflicts)(?:\/[a-f\d]+)?)?\/?(?:[?#][^\s]*)?$/i;

export function parsePullRequestUrl(raw: string) {
  const match = pullRequestUrl.exec(raw);
  if (!match) return undefined;
  const owner = match[1]!.toLowerCase();
  const repo = match[2]!.toLowerCase();
  const number = match[3]!;
  return { url: `https://github.com/${owner}/${repo}/pull/${number}`, owner, repo, number };
}

// Consume whole URL tokens (including non-GitHub origins) and skip inline code.
const proseToken =
  /(`+)[\s\S]*?[^`]\1(?!`)|\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>()[\]`"'，。；！？、：“”‘’（）【】《》「」『』]+/gi;
const suggestionExclusions = [
  /(?:不需要|不必|不用|不要|别|无需)[^\n，。！？；、,.;!?]{0,8}(?:建议|修改意见)/,
  /\b(?:no|without|skip)\s+(?:any\s+)?(?:suggestions?|recommendations?)\b/i,
  /\b(?:don['’]t|do not)\s+(?:suggest\b|(?:offer|give|provide|include|need|want)\s+(?:\w+\s+){0,3}(?:suggestions?|recommendations?))/i,
];
const suggestionRequests = [
  /(?:修改|改进|改善|改良|优化|改动|修复|重构|整改|改写)\s*(?:的\s*)?(?:具体\s*)?(?:建议|意见|方案|方向)/,
  /(?:给|提|提供|想听|需要|有)[^\n，。！？；、,.;!?]{0,8}(?:建议|修改意见)/,
  /(?:怎么|怎样|如何)(?:才能|可以)?(?:改|修|优化|重构)|(?:哪些|什么|哪里|哪儿|有何|有没有)[^\n，。！？；、,.;!?]{0,12}(?:改进|优化|修改)|(?:改进|优化|修改)的地方/,
  /^(?:请\s*)?建议(?:一下)?[呢吗？?。！!]*$/,
  /\b(?:suggest|recommend)\s+(?:\w+\s+){0,3}(?:improvements?|changes?|fixes|ways|edits?|refactors?|optimizations?)\b/i,
  /\b(?:give|provide|offer|share|include|add|make|generate|list|want|need|with|and|any|your)\s+(?:[\w-]+\s+){0,4}(?:suggestions?|recommendations?)\b/i,
  /\b(?:how|where|ways?)\s+(?:(?:can|could|should|would)\s+\w+\s+|to\s+)(?:improve|fix|refactor|optimi[sz]e|change)\b/i,
  /\bwhat\s+(?:(?:can|could|should|would)\s+\w+\s+(?:improve|fix|refactor|change)|(?:needs?|could use)\s+(?:improvement|changing))\b/i,
  /^(?:(?:code|change|improvement|fix|refactor)\s+)?(?:suggestions?|recommendations?)[?.!\s]*$/i,
];

function readProse(text: string) {
  const pullRequests = new Set<string>();
  let request = "";
  let from = 0;
  const prose = text
    .replace(proseToken, (token: string, codeMarker: string | undefined, index: number) => {
      if (codeMarker) return " ";
      // Strip sentence punctuation, but never turn a trailing dot segment into "/".
      const url = token.replace(/(?<![/.])[.,;:!?]+$|[,;:!?]+$/, "");
      const target = parsePullRequestUrl(url);
      if (target) {
        pullRequests.add(target.url);
        request += text.slice(from, index);
        from = index + url.length;
      }
      return " ";
    })
    .trim();
  return {
    request: (request + text.slice(from)).trim(),
    pullRequests: [...pullRequests],
    includeSuggestions:
      !suggestionExclusions.some((pattern) => pattern.test(prose)) &&
      suggestionRequests.some((pattern) => pattern.test(prose)),
  };
}

function startsWithCode(line: string): boolean {
  return /^(?:import\s+(?:[\w*{]|["'])|(?:export\s+)?(?:async\s+)?(?:function|class|interface|const|let|var|def|fn|func|struct|package)\s+[A-Za-z_$]|(?:SELECT|INSERT INTO|CREATE TABLE)\s|(?:public|private)\s+(?:static\s+)?\w+\s+\w+|#!\/|<\/?[A-Za-z][\w-]*[\s/>]|\{(?:\s*$|\s*"[^"]+"\s*:)|\w+(?:\.\w+)*\s*\([^)]*\);)/.test(
    line.trim(),
  );
}

export function readReviewInput(text: string) {
  const lines = text.trim().split(/\r?\n/);
  const codeStart = lines.findIndex(startsWithCode);
  if (codeStart >= 0) {
    const intro = lines.slice(0, codeStart).join("\n");
    if (!/^\s*(?:```|~~~)/m.test(intro)) {
      return {
        ...readProse(intro),
        snippet: lines.slice(codeStart).join("\n"),
        unclosedFence: false,
      };
    }
  }
  const prose: string[] = [];
  const snippets: string[] = [];
  let fence: { marker: string; code: string[] } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const closingMarker = line.trim();
      if (
        closingMarker.length >= fence.marker.length &&
        closingMarker[0] === fence.marker[0] &&
        /^(?:`+|~+)$/.test(closingMarker)
      ) {
        snippets.push(fence.code.join("\n"));
        fence = null;
      } else {
        fence.code.push(line);
      }
      continue;
    }
    const openingMarker = /^ {0,3}(`{3,}(?!`)[^`]*|~{3,}.*)$/.exec(line)?.[1];
    const marker = openingMarker?.match(/^(`+|~+)/)?.[0];
    if (marker) {
      fence = { marker, code: [] };
      prose.push("");
    } else {
      prose.push(line);
    }
  }
  return {
    ...readProse(prose.join("\n")),
    snippet: snippets.length ? snippets.join("\n\n") : null,
    unclosedFence: !!fence,
  };
}
