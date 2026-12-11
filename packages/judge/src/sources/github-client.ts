import { Buffer } from "node:buffer";
import type { SourceCollector } from "./shared.js";
import type { SourceOptions } from "./types.js";

export type Json = Record<string, unknown>;
export const object = (value: unknown): Json => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid_response");
  return value as Json;
};
export const string = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("invalid_response");
  return value;
};
export const sha = (value: unknown): string => {
  const result = string(value);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(result)) throw new Error("invalid_object_identity");
  return result;
};
export const component = (value: string) => encodeURIComponent(value);

export function errorCode(error: unknown): string {
  // Never surface fetch error messages/URLs/headers, which can contain caller secrets.
  return error instanceof Error && /^[a-z][a-z0-9_]+$/.test(error.message)
    ? error.message
    : "source_unavailable";
}

export interface GithubClient {
  active(): void;
  authorize(repo: string): void;
  api(repo: string, path: string): Promise<unknown>;
  commit(repo: string, ref: string): Promise<string>;
  pages(repo: string, endpoint: string, accept: (row: Json) => boolean): Promise<void>;
}

/** One authorized, bounded REST GET client for the lifetime of a source session. */
export function githubClient(collector: SourceCollector, options: SourceOptions): GithubClient {
  const { limits } = collector;
  const active = () => {
    if (collector.cancelled()) throw new Error("cancelled");
  };
  const authorize = (repo: string) => {
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      repo.split("/").some((part) => part === "." || part === "..")
    )
      throw new Error("invalid_repository");
    const allowed = options.github?.repositories;
    if (allowed && !allowed.some((r) => r.toLowerCase() === repo.toLowerCase()))
      throw new Error("repository_not_authorized");
    // Without a caller allowlist, only the explicitly selected repository and its PR fork are used.
  };
  const api = async (repo: string, path: string): Promise<unknown> => {
    active();
    authorize(repo);
    if (!collector.request()) throw new Error("request_limit");
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (options.github?.token) headers.Authorization = `Bearer ${options.github.token}`;
    let response: Response;
    try {
      response = await (options.github?.fetch ?? globalThis.fetch)(
        `https://api.github.com/repos/${repo}${path ? `/${path}` : ""}`,
        {
          method: "GET",
          headers,
          redirect: "error",
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
    } catch {
      active();
      throw new Error("network_unavailable");
    }
    active();
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`http_${response.status}`);
    }
    const cap = Math.max(
      65536,
      Math.min(32 * 1024 * 1024, limits.maxEntries * 512 + limits.maxFileBytes * 2),
    );
    const reader = response.body?.getReader();
    if (!reader) throw new Error("empty_response");
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        active();
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > cap) {
          await reader.cancel();
          throw new Error("response_limit");
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    active();
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("invalid_response");
    }
  };
  const commit = async (repo: string, ref: string) =>
    sha(object(await api(repo, `commits/${component(ref)}`)).sha);
  const pages = async (repo: string, endpoint: string, accept: (row: Json) => boolean) => {
    for (let page = 1; ; page++) {
      const rows = await api(
        repo,
        `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      if (!Array.isArray(rows)) throw new Error("invalid_response");
      for (const raw of rows) {
        if (!accept(object(raw))) return;
      }
      if (rows.length < 100) return;
    }
  };
  return { active, authorize, api, commit, pages };
}
