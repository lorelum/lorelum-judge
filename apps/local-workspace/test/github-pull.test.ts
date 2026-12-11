import { expect, test } from "bun:test";
import { pullRequestRepositories } from "../src/github-pull.js";

const url = "https://github.com/Org/Project/pull/7";
const publicRef = { repo: { full_name: "Org/Project", private: false } };
const signal = new AbortController().signal;

function metadataResponse(metadata: unknown) {
  return Object.assign(async () => Response.json(metadata), { preconnect: fetch.preconnect });
}

test("only the public base and named source fork are authorized by PR metadata", async () => {
  const metadata = {
    base: publicRef,
    head: { repo: { full_name: "Fork/Project", private: false } },
  };
  const sent: { url: string; authorization: string | null; redirect?: RequestRedirect }[] = [];
  const request: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({
        url: input instanceof Request ? input.url : String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        ...(init?.redirect ? { redirect: init.redirect } : {}),
      });
      return Response.json(metadata);
    },
    { preconnect: fetch.preconnect },
  );
  const token = "fixture-token";
  const result = await pullRequestRepositories(`${url}/files?q=1#diff-a`, signal, token, request);
  expect(sent).toEqual([
    {
      url: "https://api.github.com/repos/org/project/pulls/7",
      authorization: `Bearer ${token}`,
      redirect: "manual",
    },
  ]);
  expect(result.repositories).toEqual(["org/project", "Fork/Project"]);
  const invalid = await pullRequestRepositories(`${url}/../8`, signal, token, request);
  expect(invalid.repositories).toBeUndefined();
  expect(sent).toHaveLength(1);
});

test("malformed GitHub metadata cannot authorize a repository", async () => {
  for (const metadata of [
    null,
    [],
    { base: publicRef, head: null },
    { base: publicRef, head: { repo: null } },
    { base: { repo: { full_name: "different/project", private: false } }, head: publicRef },
    { base: { repo: { full_name: ["org/project"], private: false } }, head: publicRef },
    { base: publicRef, head: { repo: { full_name: "fork/project" } } },
    { base: publicRef, head: { repo: { full_name: "fork/project", private: "false" } } },
    { base: publicRef, head: { repo: { full_name: "fork/..", private: false } } },
    { base: publicRef, head: { repo: { full_name: "fork/project?next=other", private: false } } },
  ]) {
    const result = await pullRequestRepositories(
      url,
      signal,
      "fixture-token",
      metadataResponse(metadata),
    );
    expect(result).toEqual({
      invalidate: true,
      traceCode: "github_repository_mismatch",
      error: "无法核验 PR 的基础仓库与来源仓库。",
    });
  }
});

test("a private base or head cannot be used, even when the API returns its metadata", async () => {
  const privateRef = { repo: { ...publicRef.repo, private: true } };
  for (const token of [undefined, "fixture-token"]) {
    for (const metadata of [
      { base: privateRef, head: publicRef },
      { base: publicRef, head: privateRef },
    ]) {
      const result = await pullRequestRepositories(url, signal, token, metadataResponse(metadata));
      expect(result).toEqual({
        invalidate: true,
        traceCode: "github_visibility",
        error: "只支持公开 PR，且基础仓库和来源仓库均须公开。",
      });
    }
  }
});
