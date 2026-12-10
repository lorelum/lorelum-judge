export type TaskKind = "chat" | "review" | "planning";
export type TaskRun = { readonly identity: string; readonly requestId: string };
export type ActiveRuns = Record<TaskKind, TaskRun | null>;

// A stop pressed before the start response/SSE sample belongs to this submission,
// not to whichever run happens to be active when that sample eventually arrives.
export class SubmittedTask {
  stopRequested = false;
  #finished = false;
  #identity: string | null = null;
  #waiting?: PromiseWithResolvers<string | null>;

  constructor(
    readonly kind: TaskKind,
    readonly requestId: string,
  ) {}

  stop(run: TaskRun | null | undefined): Promise<string | null> {
    this.stopRequested = true;
    this.observe(run);
    if (this.#identity || this.#finished) return Promise.resolve(this.#identity);
    this.#waiting ??= Promise.withResolvers<string | null>();
    return this.#waiting.promise;
  }

  observe(run: TaskRun | null | undefined): void {
    if (!this.#finished && run?.requestId === this.requestId) {
      this.#identity ??= run.identity;
      this.#waiting?.resolve(this.#identity);
    }
  }

  finish(): void {
    this.#finished = true;
    this.#waiting?.resolve(this.#identity);
  }
}
