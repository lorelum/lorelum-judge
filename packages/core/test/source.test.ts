import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  classifyPrFile,
  countLines,
  extractModuleKey,
  extractRelativeImports,
  fetchPublicPrSnapshot,
  parsePublicPrUrl,
  SourceError,
} from "../src/index.js";

const BASE_SHA = "4f9634a5a8f0c90b118d156510d5851d138e0321";
const HEAD_SHA = "5d9847dcb249a93aeac5fb89de3efa56d4908d6c";
const MERGE_SHA = "1111111111111111111111111111111111111111";
const NEW_HEAD_SHA = "9999999999999999999999999999999999999999";

function makeGitBlob(content: string | Buffer) {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const sha = createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
  return {
    sha,
    size: bytes.byteLength,
    encoding: "base64",
    content: bytes.toString("base64"),
  };
}

function asFetch(fn: (url: URL, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return fn(new URL(href), init);
    },
    { preconnect: fetch.preconnect },
  );
}

describe("parsePublicPrUrl", () => {
  test("规范化各种合法公开 PR 链接", () => {
    expect(parsePublicPrUrl("https://github.com/Lorelum/Demo/pull/272/files?w=1#diff-1")).toEqual({
      owner: "lorelum",
      repo: "demo",
      number: 272,
      canonicalUrl: "https://github.com/lorelum/demo/pull/272",
    });
    expect(parsePublicPrUrl("https://github.com/org/repo/pull/9/commits/abcdef")).toEqual({
      owner: "org",
      repo: "repo",
      number: 9,
      canonicalUrl: "https://github.com/org/repo/pull/9",
    });
  });

  test("拒绝非法域名、路径穿越和凭据链接", () => {
    expect(parsePublicPrUrl("https://evil.example/org/repo/pull/1")).toBeNull();
    expect(parsePublicPrUrl("https://user:pass@github.com/org/repo/pull/1")).toBeNull();
    expect(parsePublicPrUrl("https://github.com/../repo/pull/1")).toBeNull();
    expect(parsePublicPrUrl("https://github.com/org/repo/issues/1")).toBeNull();
    expect(parsePublicPrUrl("https://github.com/org/repo/pull/0")).toBeNull();
  });
});

describe("零模型文件分类、模块归组与静态导入扫描", () => {
  test("准确区分核心代码、测试与文档配置", () => {
    expect(classifyPrFile("packages/core/src/source/github.ts")).toBe("core");
    expect(classifyPrFile("packages/core/test/source.test.ts")).toBe("test");
    expect(classifyPrFile("src/__tests__/auth.ts")).toBe("test");
    expect(classifyPrFile("docs/build-journal.md")).toBe("docs_config");
    expect(classifyPrFile("package.json")).toBe("docs_config");
    expect(classifyPrFile("biome.json")).toBe("docs_config");
  });

  test("提取稳定模块键与相对导入目标", () => {
    expect(extractModuleKey("packages/engine/src/query/cache.ts")).toBe("packages/engine/query");
    expect(extractModuleKey("packages/backend/src/modules/auth/guard.ts")).toBe(
      "packages/backend/auth",
    );
    expect(extractModuleKey("README.md")).toBe("根目录");

    const imports = extractRelativeImports(
      "packages/engine/src/query/cache.ts",
      `
        import { version } from "./version.js";
        import type { Store } from "../store/index.ts";
        import { external } from "zod";
      `,
    );
    expect(imports).toEqual([
      "packages/engine/src/query/version",
      "packages/engine/src/store/index",
    ]);
  });

  test("正确计算行数（末尾换行不虚增空行）", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\r\nb\r\nc")).toBe(3);
  });
});

describe("fetchPublicPrSnapshot", () => {
  test("拉取固定版本双侧变更、完成零模型画像并显式记录超限和二进制文件", async () => {
    const oldCache = makeGitBlob("export const key = (q: string) => q;\n");
    const newCache = makeGitBlob(
      'import { version } from "./version.js";\nexport const key = (q: string) => version + ":" + q;\n',
    );
    const addedVersion = makeGitBlob("export const version = 2;\n");
    const deletedLegacy = makeGitBlob("export const legacy = true;\n");
    const testBlob = makeGitBlob('import { key } from "./cache.js";\nconsole.log(key("a"));\n');
    const binaryBlob = makeGitBlob(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    const blobs = new Map([
      [oldCache.sha, oldCache],
      [newCache.sha, newCache],
      [addedVersion.sha, addedVersion],
      [deletedLegacy.sha, deletedLegacy],
      [testBlob.sha, testBlob],
      [binaryBlob.sha, binaryBlob],
    ]);

    const requests: string[] = [];
    let overviewFiredBeforeBlobs = false;
    const mockFetch = asFetch(async (url) => {
      const key = `${url.pathname}${url.search}`;
      requests.push(key);
      if (url.pathname === "/repos/lorelum/demo/pulls/272") {
        return Response.json({
          title: "feat(query): versioned cache keys",
          body: "Adds schema version to cache key.",
          base: { sha: BASE_SHA, repo: { full_name: "lorelum/demo", private: false } },
          head: { sha: HEAD_SHA, repo: { full_name: "lorelum/demo", private: false } },
        });
      }
      if (url.pathname === `/repos/lorelum/demo/compare/${BASE_SHA}...${HEAD_SHA}`) {
        return Response.json({ merge_base_commit: { sha: MERGE_SHA } });
      }
      if (key === `/repos/lorelum/demo/git/trees/${MERGE_SHA}?recursive=1`) {
        return Response.json({
          tree: [
            {
              path: "packages/engine/src/query/cache.ts",
              type: "blob",
              mode: "100644",
              sha: oldCache.sha,
              size: oldCache.size,
            },
            {
              path: "packages/engine/src/query/legacy.ts",
              type: "blob",
              mode: "100644",
              sha: deletedLegacy.sha,
              size: deletedLegacy.size,
            },
          ],
        });
      }
      if (key === `/repos/lorelum/demo/git/trees/${HEAD_SHA}?recursive=1`) {
        return Response.json({
          tree: [
            {
              path: "packages/engine/src/query/cache.ts",
              type: "blob",
              mode: "100644",
              sha: newCache.sha,
              size: newCache.size,
            },
            {
              path: "packages/engine/src/query/version.ts",
              type: "blob",
              mode: "100644",
              sha: addedVersion.sha,
              size: addedVersion.size,
            },
            {
              path: "packages/engine/src/query/cache.test.ts",
              type: "blob",
              mode: "100644",
              sha: testBlob.sha,
              size: testBlob.size,
            },
            {
              path: "docs/logo.png",
              type: "blob",
              mode: "100644",
              sha: binaryBlob.sha,
              size: binaryBlob.size,
            },
            {
              path: "packages/engine/src/huge.ts",
              type: "blob",
              mode: "100644",
              sha: "a".repeat(40),
              size: 999_999,
            },
          ],
        });
      }
      const blobMatch = /^\/repos\/lorelum\/demo\/git\/blobs\/([a-f0-9]{40})$/.exec(url.pathname);
      if (blobMatch?.[1] && blobs.has(blobMatch[1])) {
        // 故意制造乱序返回延迟，验证并发抓取不会打乱最终输出顺序
        if (blobMatch[1] === oldCache.sha) await new Promise((r) => setTimeout(r, 15));
        return Response.json(blobs.get(blobMatch[1]));
      }
      return new Response("not found", { status: 404 });
    });

    const snapshot = await fetchPublicPrSnapshot("https://github.com/lorelum/demo/pull/272", {
      fetch: mockFetch,
      onOverview: (overview) => {
        overviewFiredBeforeBlobs = !requests.some((r) => r.includes("/git/blobs/"));
        expect(overview.fileCounts).toEqual({ total: 6, core: 4, test: 1, docsConfig: 1 });
      },
    });
    expect(overviewFiredBeforeBlobs).toBe(true);

    expect(snapshot.title).toBe("feat(query): versioned cache keys");
    expect(snapshot.baseSha).toBe(BASE_SHA);
    expect(snapshot.headSha).toBe(HEAD_SHA);
    expect(snapshot.mergeBaseSha).toBe(MERGE_SHA);
    expect(snapshot.fileCounts).toEqual({ total: 6, core: 4, test: 1, docsConfig: 1 });
    expect(snapshot.files.map((f) => `${f.path}:${f.status}`)).toEqual([
      "packages/engine/src/query/cache.ts:modified",
      "packages/engine/src/query/legacy.ts:deleted",
      "packages/engine/src/query/version.ts:added",
      "packages/engine/src/query/cache.test.ts:added",
    ]);
    const cacheFile = snapshot.files[0];
    expect(cacheFile?.oldFile?.lineCount).toBe(1);
    expect(cacheFile?.newFile?.lineCount).toBe(2);
    expect(cacheFile?.relativeImports).toEqual(["packages/engine/src/query/version"]);

    expect(snapshot.omitted.map((o) => o.path)).toEqual([
      "packages/engine/src/huge.ts",
      "docs/logo.png",
    ]);
    // 最后必须复核过一次 PR 元数据防止版本漂移
    expect(requests.filter((r) => r === "/repos/lorelum/demo/pulls/272")).toHaveLength(2);
  });

  test("拒绝私有仓库 PR", async () => {
    const mockFetch = asFetch(() =>
      Response.json({
        title: "secret",
        body: "",
        base: { sha: BASE_SHA, repo: { full_name: "lorelum/priv", private: true } },
        head: { sha: HEAD_SHA, repo: { full_name: "lorelum/priv", private: true } },
      }),
    );

    await expect(
      fetchPublicPrSnapshot("https://github.com/lorelum/priv/pull/1", { fetch: mockFetch }),
    ).rejects.toMatchObject({ code: "private_repo" });
  });

  test("清晰区分 404 与 GitHub API 配额耗尽", async () => {
    const fetch404 = asFetch(() => new Response("Not Found", { status: 404 }));
    await expect(
      fetchPublicPrSnapshot("https://github.com/lorelum/missing/pull/1", { fetch: fetch404 }),
    ).rejects.toMatchObject({ code: "not_found", httpStatus: 404 });

    const fetchQuota = asFetch(
      () =>
        new Response("rate limited", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" },
        }),
    );
    await expect(
      fetchPublicPrSnapshot("https://github.com/lorelum/demo/pull/1", { fetch: fetchQuota }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      httpStatus: 403,
      resetAt: new Date(1800000000 * 1000).toISOString(),
    });
  });

  test("拦截未通过 Git SHA-1 完整性校验的篡改文件", async () => {
    const expected = makeGitBlob("export const safe = 1;\n");
    const mockFetch = asFetch((url) => {
      const key = `${url.pathname}${url.search}`;
      if (url.pathname === "/repos/lorelum/demo/pulls/1") {
        return Response.json({
          title: "tampered",
          body: "",
          base: { sha: BASE_SHA, repo: { full_name: "lorelum/demo", private: false } },
          head: { sha: HEAD_SHA, repo: { full_name: "lorelum/demo", private: false } },
        });
      }
      if (url.pathname.includes("/compare/")) {
        return Response.json({ merge_base_commit: { sha: BASE_SHA } });
      }
      if (key === `/repos/lorelum/demo/git/trees/${BASE_SHA}?recursive=1`) {
        return Response.json({ tree: [] });
      }
      if (key === `/repos/lorelum/demo/git/trees/${HEAD_SHA}?recursive=1`) {
        return Response.json({
          tree: [
            {
              path: "src/a.ts",
              type: "blob",
              mode: "100644",
              sha: expected.sha,
              size: expected.size,
            },
          ],
        });
      }
      if (url.pathname === `/repos/lorelum/demo/git/blobs/${expected.sha}`) {
        return Response.json({
          encoding: "base64",
          content: Buffer.from("export const tampered = 999;\n", "utf8").toString("base64"),
        });
      }
      return new Response("not found", { status: 404 });
    });

    await expect(
      fetchPublicPrSnapshot("https://github.com/lorelum/demo/pull/1", { fetch: mockFetch }),
    ).rejects.toMatchObject({ code: "integrity_mismatch" });
  });

  test("读取中途 PR 产生新提交时立即中止并报告版本漂移", async () => {
    let prCalls = 0;
    const added = makeGitBlob("export const x = 1;\n");
    const mockFetch = asFetch((url) => {
      const key = `${url.pathname}${url.search}`;
      if (url.pathname === "/repos/lorelum/demo/pulls/1") {
        prCalls++;
        return Response.json({
          title: "moving target",
          body: "",
          base: { sha: BASE_SHA, repo: { full_name: "lorelum/demo", private: false } },
          head: {
            sha: prCalls === 1 ? HEAD_SHA : NEW_HEAD_SHA,
            repo: { full_name: "lorelum/demo", private: false },
          },
        });
      }
      if (url.pathname.includes("/compare/")) {
        return Response.json({ merge_base_commit: { sha: BASE_SHA } });
      }
      if (key === `/repos/lorelum/demo/git/trees/${BASE_SHA}?recursive=1`) {
        return Response.json({ tree: [] });
      }
      if (key === `/repos/lorelum/demo/git/trees/${HEAD_SHA}?recursive=1`) {
        return Response.json({
          tree: [
            { path: "src/x.ts", type: "blob", mode: "100644", sha: added.sha, size: added.size },
          ],
        });
      }
      if (url.pathname === `/repos/lorelum/demo/git/blobs/${added.sha}`) {
        return Response.json(added);
      }
      return new Response("not found", { status: 404 });
    });

    try {
      await fetchPublicPrSnapshot("https://github.com/lorelum/demo/pull/1", { fetch: mockFetch });
      throw new Error("Expected version_changed error");
    } catch (error) {
      expect(error).toBeInstanceOf(SourceError);
      expect(error).toMatchObject({
        code: "version_changed",
        oldHead: HEAD_SHA,
        newHead: NEW_HEAD_SHA,
      });
    }
  });

  test("只读 GitHub GET 遇到瞬时网络异常时有限重试成功，但不重试 404 或 429", async () => {
    const added = makeGitBlob("export const retryOk = true;\n");
    let blobAttempts = 0;

    const flakyFetch = asFetch((url) => {
      const key = `${url.pathname}${url.search}`;
      if (url.pathname === "/repos/lorelum/demo/pulls/1") {
        return Response.json({
          title: "transient network test",
          body: "",
          base: { sha: BASE_SHA, repo: { full_name: "lorelum/demo", private: false } },
          head: { sha: HEAD_SHA, repo: { full_name: "lorelum/demo", private: false } },
        });
      }
      if (url.pathname.includes("/compare/")) {
        return Response.json({ merge_base_commit: { sha: BASE_SHA } });
      }
      if (key === `/repos/lorelum/demo/git/trees/${BASE_SHA}?recursive=1`) {
        return Response.json({ tree: [] });
      }
      if (key === `/repos/lorelum/demo/git/trees/${HEAD_SHA}?recursive=1`) {
        return Response.json({
          tree: [
            { path: "src/ok.ts", type: "blob", mode: "100644", sha: added.sha, size: added.size },
          ],
        });
      }
      if (url.pathname === `/repos/lorelum/demo/git/blobs/${added.sha}`) {
        blobAttempts++;
        if (blobAttempts === 1) {
          throw new TypeError("socket reset");
        }
        return Response.json(added);
      }
      return new Response("not found", { status: 404 });
    });

    const snapshot = await fetchPublicPrSnapshot("https://github.com/lorelum/demo/pull/1", {
      fetch: flakyFetch,
      retryDelayMs: 0,
    });
    expect(blobAttempts).toBe(2);
    expect(snapshot.files).toHaveLength(1);

    // HTTP 429 绝对不能被自动重试
    let rateLimitCalls = 0;
    const rateLimitedFetch = asFetch(() => {
      rateLimitCalls++;
      return new Response("rate limited", {
        status: 429,
        headers: { "x-ratelimit-remaining": "0" },
      });
    });
    await expect(
      fetchPublicPrSnapshot("https://github.com/lorelum/demo/pull/1", {
        fetch: rateLimitedFetch,
        retryDelayMs: 0,
      }),
    ).rejects.toMatchObject({ code: "rate_limited", httpStatus: 429 });
    expect(rateLimitCalls).toBe(1);
  });
});
