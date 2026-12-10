import { expect, test } from "bun:test";
import { parsePullRequestUrl, readReviewInput } from "../src/review-input.js";

const url = "https://github.com/Org/Project/pull/69";
const target = url.toLowerCase();

for (const suffix of [
  "",
  "/",
  "/files",
  "/changes",
  "/checks",
  "/conflicts/",
  "/commits/deadbeef",
  "?w=1",
  "#issuecomment-123",
  "#discussion_r123",
  "/files/?w=1#diff-deadbeef",
]) {
  test(`recognizes a standalone PR link: ${url}${suffix}`, () => {
    expect(parsePullRequestUrl(url + suffix)).toEqual({
      url: target,
      owner: "org",
      repo: "project",
      number: "69",
    });
    expect(readReviewInput(url + suffix)).toMatchObject({
      pullRequests: [target],
      snippet: null,
      request: "",
      includeSuggestions: false,
    });
  });
}

test("keeps the Chinese requirement and its punctuation following a discussion anchor", () => {
  expect(readReviewInput(`${url}#discussion_r1，请重点核实取消状态。`)).toMatchObject({
    pullRequests: [target],
    request: "，请重点核实取消状态。",
  });
});

test("removes every mention of the selected PR but not quoted examples or unrelated links", () => {
  const example = `\`${url}/files\``;
  const reference = `https://example.com/?next=${url}`;
  const input = `示例 ${example}；评价 ${url}。参考 ${reference}；${target}/files?x=1，给出修改建议。`;
  expect(readReviewInput(input)).toMatchObject({
    pullRequests: [target],
    request: `示例 ${example}；评价 。参考 ${reference}；，给出修改建议。`,
    includeSuggestions: true,
  });
});

test("multiple distinct PRs and mixed PR/code remain distinguishable from one source", () => {
  const other = "https://github.com/org/project/pull/70";
  expect(readReviewInput(`${url}/files、${other}#issuecomment-1`).pullRequests).toEqual([
    target,
    other,
  ]);
  const code = `const example = "${other}";`;
  for (const snippet of [code, `\`\`\`ts\n${code}\n\`\`\``]) {
    expect(readReviewInput(`${url}/files\n${snippet}`)).toMatchObject({
      pullRequests: [target],
      snippet: code,
    });
  }
});

test("PR-like text in code is not a source or a request for suggestions", () => {
  const code = `const note = "给出修改建议 ${url}";`;
  for (const snippet of [code, `~~~ts\n${code}\n~~~`]) {
    expect(readReviewInput(`检查以下代码\n${snippet}`)).toMatchObject({
      request: "检查以下代码",
      pullRequests: [],
      includeSuggestions: false,
      snippet: code,
    });
  }
  expect(readReviewInput(`\`\`\`\n${url}/files`)).toMatchObject({
    pullRequests: [],
    unclosedFence: true,
  });
});

test("lookalike origins, non-PR paths and partial matches stay in the user's text", () => {
  for (const text of [
    "http://github.com/org/repo/pull/69",
    "https://github.com.example/org/repo/pull/69",
    "https://github.com@elsewhere.invalid/org/repo/pull/69",
    `https://example.com/?next=${url}`,
    "https://github.com/org/../pull/69",
    "https://github.com/./org/project/pull/69",
    "https://github.com/org/project/%2e%2e/project/pull/69",
    "https://github.com/org/repo/issues/69",
    `${url}oops`,
    `${url}/../70`,
    `${url}/.`,
    `${url}/files/..`,
    `${url}/commits/abc/extra`,
    `\`${url}/files\``,
  ]) {
    expect(parsePullRequestUrl(text)).toBeUndefined();
    expect(readReviewInput(text)).toMatchObject({ request: text, pullRequests: [], snippet: null });
  }
});

test("the host accepts only a complete raw token and preserves large PR numbers", () => {
  for (const raw of [` ${url}`, `${url}\n`, `${url},`, `review ${url}`])
    expect(parsePullRequestUrl(raw)).toBeUndefined();
  const number = "99999999999999999";
  expect(parsePullRequestUrl(`https://github.com/Org/Project/pull/${number}`)?.number).toBe(number);
});
