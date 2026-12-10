import { expect, test } from "bun:test";
import { readObservations } from "../src/reading-observations.js";

test("uncited pending questions own repeated limitations but not the other clauses in a mixed verdict", () => {
  const input =
    "benchmark 请求协议是否拒绝空查询文本（或纯分隔符文本）并限制 Store 根？\n查询投影对空文本会生成一个空文本视图，是否会到达编码器取决于协议校验。";
  const rebuild =
    "构建/重建路径在读到不兼容元数据时是否会重建，而不会把迁移后被清空的向量表当作 ready？\n迁移只删表重建、不复制行也不改元数据，若读取端直接信任元数据，升级后查询会静默返回空结果。";
  const locks = "索引构建/重建所用的锁与事务在已读范围之外，无法确认并发重建同一缓存时的行为。";
  const cost = "向量读取与候选规模的实现未读到，无法对实际负载下的代价下结论。";
  const body = readObservations(
    [
      {
        origin: "verdict",
        kind: "note",
        text: `嵌入批次逐项校验。有限不足：空或纯分隔符的查询文本会生成一个文本为空的视图，是否有上游校验尚未核实。${locks}`,
        citations: [{ evidenceId: "limits", location: "locks.ts:14" }],
      },
      {
        origin: "summary",
        kind: "note",
        text: "输入有字节上限。有限不足：迁移重建向量表时既不复制行也不清理元数据，一致性依赖 profile 变化使元数据判为不兼容，读取/构建端是否总做该判断未读到。",
        citations: [{ evidenceId: "schema", location: "schema.ts:7" }],
      },
      { origin: "pending", kind: "question", text: rebuild, citations: [] },
      { origin: "pending", kind: "question", text: input, citations: [] },
      {
        origin: "verdict",
        kind: "note",
        text: `输入字节数有上限；${cost}`,
        citations: [{ evidenceId: "read", location: "read.ts:8" }],
      },
    ],
    null,
  );
  for (const question of [rebuild, input]) {
    expect(body).toContain(`• ${question}\n• `);
  }
  expect(body).toContain(`${locks}\n该段所引材料：locks.ts:14`);
  expect(body).toContain(`${cost}\n该段所引材料：read.ts:8`);
  expect(body).not.toMatch(/上游校验|总做该判断|有限不足|嵌入批次|输入字节数|schema\.ts/);
});

test("a migration recommendation keeps its release condition and both anchored scripts, not the secondary retelling", () => {
  const migration =
    "本次改动引入：重复迁移\n0001 迁移写入的视图枚举被 0002 完全取代，对终态没有贡献。\n在尚未部署且允许改写迁移历史时，可把两步合并为一步并同步更新 journal 登记；若已执行过 0001，则保留历史。";
  const body = readObservations(
    [
      {
        origin: "verdict",
        kind: "concern",
        text: "同一 PR 内新增的 0001 迁移写入的视图枚举被紧随其后的 0002 完全取代，对终态没有贡献。",
        citations: [{ evidenceId: "schema", location: "schema.ts" }],
      },
      {
        origin: "problem",
        kind: "minor",
        text: migration,
        citations: [
          { evidenceId: "journal", location: "_journal.json（修改前）" },
          { evidenceId: "first", location: "0001.sql:1–17（修改后）" },
          { evidenceId: "second", location: "0002.sql:1–17（修改后）" },
        ],
      },
    ],
    null,
  );
  expect(body).toContain(
    `影响较小的发现\n• ${migration}\n依据：0001.sql:1–17（修改后）；0002.sql:1–17（修改后）`,
  );
  expect(body).not.toMatch(/紧随其后|schema\.ts|需要关注/);
});

test("a historical partial keeps one migration question and the missing material, not the verifier's checklist", () => {
  const migration = { evidenceId: "new-sql", location: "migrations/0002.sql（修改后）" };
  const metadata = { evidenceId: "new-meta", location: "index/metadata.ts（修改后）" };
  const question = "旧库的索引版本号是否低于 3，从而使迁移后的旧索引被判为 incompatible 并重建？";
  const why =
    "迁移只删除并重建语义向量表，不改元数据表；若旧版本号已是 3 且服务只信任元数据，空索引可能仍为 ready。";
  const body = readObservations(
    [
      {
        kind: "note",
        text: "已读范围内没有确认会直接导致正常使用失败的问题；但迁移重建语义向量表后，旧库是否会自动判为需重建仍取决于旧版本常量和读取/服务分支，这是合并前最需要核实的点。",
        citations: [metadata, migration],
      },
      { kind: "question", text: `${question}\n${why}`, citations: [migration, metadata] },
      {
        kind: "question",
        text: "写入端已生成 full/task-card/body，最终重建迁移与读取类型校验也使用同一组值；但迁移删除向量表后，旧库是否因索引版本号或行数校验而重建，取决于未展示的旧版本常量和消费端，无法判定空索引是否会被当成 ready。",
        citations: [metadata, migration],
      },
      {
        kind: "note",
        text: "已读路径未显示越权或敏感信息泄漏。迁移后的数据一致性未决在 behavior 项，不重复计为安全缺陷。缓存根路径的绝对路径校验未在已读范围，另行列为待核。",
        citations: [metadata],
      },
      {
        kind: "note",
        text: "批量嵌入显式按批顺序 await，未发现共享状态交错。",
        citations: [migration],
      },
      {
        kind: "question",
        text: "需要作者决定：是否还要支持中间发布版本？\n发布约定没有记录。",
        citations: [],
      },
      {
        kind: "concern",
        text: "逐行将 practiceId 载入内存后再计数，大库的峰值内存需要测量。",
        citations: [metadata],
      },
    ],
    [{ code: "report_mismatch", path: "$.pending[1].read", message: "verifier detail" }],
  );
  expect(body.split("\n\n")[0]).not.toContain(question);
  expect(body).toContain(`${question}\n${why}`);
  expect(body.match(/空索引/g)).toHaveLength(1);
  expect(body.match(/依据：/g)).toHaveLength(2);
  expect(body).toContain("缺失的审查材料\n未见旧版本常量和消费端。");
  expect(body).toContain("需要作者决定\n• 是否还要支持中间发布版本？");
  expect(body).toContain("逐行将 practiceId 载入内存");
  expect(body).toContain("已静态查看");
  expect(body).not.toMatch(
    /写入端已生成|读取\/服务分支|另行列为|behavior 项|缓存根路径|未采纳|verifier detail|未发现共享状态/,
  );
});

test("separate pending facts and an adverse verdict on the same source retain their citations and scope", () => {
  const citations = ["new", "old", "context"].map((side) => ({
    evidenceId: side,
    location:
      side === "new"
        ? "cache.ts:91（修改后）"
        : side === "old"
          ? "cache.ts:17（修改前）"
          : "types.ts",
  }));
  const body = readObservations(
    [
      {
        origin: "pending",
        kind: "question",
        text: "A cache read can race with prune: is the lease held?\nThe consumer was not shown.",
        citations,
      },
      {
        origin: "pending",
        kind: "question",
        text: "A cache read can race with migration: is the schema version pinned?\nThe version guard was not shown.",
        citations,
      },
      {
        kind: "question",
        text: "A cache read can race with prune: can the compactor delete a row twice?",
        citations,
      },
      {
        origin: "verdict",
        kind: "concern",
        text: "A cache read allocates all row IDs before it counts them.",
        citations,
      },
    ],
    null,
    "材料范围：cache.ts（修改后）未展示第 92–146 行。",
  );
  expect(body).toContain("is the lease held?");
  expect(body).toContain("is the schema version pinned?");
  expect(body).toContain("can the compactor delete a row twice?");
  expect(body).toContain("allocates all row IDs");
  expect(body).toContain("cache.ts:91（修改后）；cache.ts:17（修改前）");
  expect(body).not.toContain("types.ts");
  expect(body).toContain("缺失的审查材料\ncache.ts（修改后）未展示第 92–146 行。");
});
