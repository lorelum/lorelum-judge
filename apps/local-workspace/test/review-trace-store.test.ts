import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ReviewTrace, sanitizeReviewTrace } from "../src/review-trace.js";
import { createReviewTraceStore } from "../src/review-trace-store.js";
import { createWorkspaceServer } from "../src/server.js";
import { SessionRouter } from "../src/session.js";

function checkpoint(): ReviewTrace {
  return {
    id: randomUUID(),
    startedAt: 1,
    updatedAt: 2,
    stage: "formal",
    status: "running",
    githubRequests: 4,
    modelRequests: 1,
    calls: [{ stage: "formal", startedAt: 2 }],
  };
}

function inJournal(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-trace-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a restarted host can retrieve the exact last observed checkpoint; never treat it as resumed work", () =>
  inJournal((dir) => {
    const trace = checkpoint();
    const store = createReviewTraceStore(dir);
    store.write(trace);
    trace.calls[0]!.httpStatus = 200;
    trace.calls[0]!.format = "SSE";
    trace.calls[0]!.headersAt = trace.updatedAt = 3;
    store.write(trace);
    expect(createReviewTraceStore(dir).read(trace.id)).toEqual(trace);
    trace.calls[0]!.firstTextAt = 4;
    trace.calls[0]!.finishedAt = trace.updatedAt = 5;
    trace.validationPath = "$.pending[1].read";
    trace.failureCode = trace.calls[0]!.failureCode = "network_error";
    trace.status = "failed";
    store.write(trace);
    expect(createReviewTraceStore(dir).read(trace.id)).toEqual(trace);
    const path = join(dir, `${trace.id}.json`);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(trace);
    if (process.getuid) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(() => createReviewTraceStore(dir).write({ ...trace, status: "completed" })).toThrow();
    expect(() => store.write({ ...trace, startedAt: 0 })).toThrow();
    expect(store.read(trace.id)).toEqual(trace);
  }));

test("legacy JSON restores diagnostics only; raw bodies, arbitrary keys and non-allowlisted values never cross either boundary", () =>
  inJournal((dir) => {
    const trace = checkpoint();
    const marker = "private source/prompt/answer/key";
    const unsafe = {
      ...trace,
      userText: marker,
      answer: marker,
      validationPath: `$.${marker}`,
      failureCode: marker,
      calls: [
        {
          ...trace.calls[0]!,
          messages: [marker],
          finishReason: marker,
          upstreamCode: marker,
          reason: marker,
          requestId: marker,
          failureCode: "upstream_error",
          httpStatus: 200,
          format: "JSON" as const,
        },
      ],
    };
    const path = join(dir, `${trace.id}.json`);
    writeFileSync(path, JSON.stringify(unsafe), { mode: 0o600 });
    const expected = {
      ...trace,
      calls: [
        {
          ...trace.calls[0]!,
          httpStatus: 200,
          format: "JSON" as const,
          failureCode: "upstream_error",
        },
      ],
    };
    const store = createReviewTraceStore(dir);
    expect(store.read(trace.id)).toEqual(expected);
    const id = randomUUID();
    store.write({ ...unsafe, id });
    expect(JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8"))).toEqual({ ...expected, id });
  }));

test("lookup refuses invalid IDs, mismatched, corrupt and oversized records; colliding files remain untouched", () =>
  inJournal((dir) => {
    const trace = checkpoint();
    const path = join(dir, `${trace.id}.json`);
    const store = createReviewTraceStore(dir);
    for (const id of ["../private", trace.id.toUpperCase(), `${trace.id}.json`, randomUUID()])
      expect(store.read(id)).toBeNull();
    for (const contents of [
      JSON.stringify(checkpoint()),
      "partial write",
      JSON.stringify({ id: trace.id }),
      " ".repeat(65536) + JSON.stringify(trace),
    ]) {
      writeFileSync(path, contents, { mode: 0o600 });
      expect(store.read(trace.id)).toBeNull();
      expect(() => store.write(trace)).toThrow();
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
  }));

test.skipIf(!process.getuid)("refuses symlinks, hardlinks and non-private files or directory", () =>
  inJournal((dir) => {
    const trace = checkpoint();
    const path = join(dir, `${trace.id}.json`);
    const unrelated = join(dir, "unrelated");
    writeFileSync(unrelated, JSON.stringify(trace), { mode: 0o600 });
    const store = createReviewTraceStore(dir);
    for (const link of [symlinkSync, linkSync]) {
      link(unrelated, path);
      expect(store.read(trace.id)).toBeNull();
      expect(() => store.write(trace)).toThrow();
      rmSync(path);
      expect(JSON.parse(readFileSync(unrelated, "utf8"))).toEqual(trace);
    }
    writeFileSync(path, JSON.stringify(trace), { mode: 0o644 });
    chmodSync(path, 0o644);
    expect(store.read(trace.id)).toBeNull();
    chmodSync(path, 0o600);
    chmodSync(dir, 0o755);
    expect(store.read(trace.id)).toBeNull();
    expect(() => store.write(checkpoint())).toThrow();
  }),
);

test("retention and count bound evict oldest owned records, never unrelated UUID-shaped files", () =>
  inJournal((dir) => {
    const expired = checkpoint();
    const oldest = checkpoint();
    const unrelated = join(dir, `${randomUUID()}.json`);
    writeFileSync(unrelated, "not a journal record", { mode: 0o600 });
    utimesSync(unrelated, new Date(0), new Date(0));
    for (const item of [expired, oldest, ...Array.from({ length: 127 }, checkpoint)]) {
      const path = join(dir, `${item.id}.json`);
      writeFileSync(path, JSON.stringify(item), { mode: 0o600 });
      const date =
        item === expired
          ? new Date(0)
          : item === oldest
            ? new Date(Date.now() - 86400000)
            : new Date();
      utimesSync(path, date, date);
    }
    const store = createReviewTraceStore(dir);
    expect(store.read(expired.id)).toBeNull();
    store.write(checkpoint());
    expect(store.read(oldest.id)).toBeNull();
    expect(readdirSync(dir)).not.toContain(`${expired.id}.json`);
    expect(readdirSync(dir)).toHaveLength(129);
    expect(readFileSync(unrelated, "utf8")).toBe("not a journal record");
  }));

test("bounded detail keeps latest failure without changing total observed counts", () => {
  const trace = checkpoint();
  trace.modelRequests = 150;
  trace.calls = Array.from({ length: 150 }, (_, i) => ({ stage: "formal", startedAt: i }));
  trace.calls.at(-1)!.failureCode = "timeout";
  const journal = sanitizeReviewTrace(trace)!;
  expect(journal.modelRequests).toBe(150);
  expect(journal.calls.length).toBeLessThan(150);
  expect(journal.calls.at(-1)).toEqual({ stage: "formal", startedAt: 149, failureCode: "timeout" });
});

test("an explicit UUID lookup on a fresh workspace returns the legacy checkpoint, not a restored turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-recovery-"));
  const trace = checkpoint();
  trace.calls[0]!.requestId = "req_ab12cd";
  writeFileSync(
    join(dir, `${trace.id}.json`),
    JSON.stringify({ ...trace, prompt: "must not leave the journal" }),
    { mode: 0o600 },
  );
  const session = new SessionRouter();
  const initial = session.snapshot();
  const store = createReviewTraceStore(dir);
  const server = createWorkspaceServer({
    session,
    readReviewTrace: (id) => session.safeReviewTrace(store.read(id)),
  });
  try {
    const headers = { "X-Local-Workspace": "1" };
    const bootstrap = await fetch(`${server.url}/api/bootstrap`, { headers });
    const { token } = (await bootstrap.json()) as { token: string };
    const response = await fetch(`${server.url}/api/review-traces/${trace.id}`, {
      headers: { ...headers, "X-CSRF-Token": token },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(trace);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const state = session.snapshot();
    expect(state.reviewTurns).toEqual([]);
    expect(state.evaluation).toEqual(initial.evaluation);
    expect(state.sequence).toBe(initial.sequence);
    // A previously harmless provider ID must not disclose a credential later supplied here.
    for (const apiKey of ["ab12cd", "new-session-key"]) {
      expect(
        (
          await session.execute({
            action: "model.configure",
            payload: {
              endpoint: "https://model.example/v1",
              model: "probe",
              apiKey,
            },
          })
        ).ok,
      ).toBe(true);
      const hidden = await fetch(`${server.url}/api/review-traces/${trace.id}`, {
        headers: { ...headers, "X-CSRF-Token": token },
      });
      expect(hidden.status).toBe(404);
      expect(await hidden.text()).not.toContain("ab12cd");
    }
  } finally {
    server.stop();
    await session.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
