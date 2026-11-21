import type { Request } from "./engine/worker";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; progress?: (p: number) => void };

/** Promise wrapper around the analysis worker. */
export class EngineClient {
  private worker: Worker;
  private seq = 0;
  private pending = new Map<number, Pending>();

  constructor() {
    this.worker = new Worker(new URL("./engine/worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (ev: MessageEvent) => {
      const { id, ok, result, error, progress } = ev.data as { id: number; ok?: boolean; result?: unknown; error?: string; progress?: number };
      const p = this.pending.get(id);
      if (!p) return;
      if (progress !== undefined) {
        p.progress?.(progress);
        return;
      }
      this.pending.delete(id);
      if (ok) p.resolve(result);
      else p.reject(new Error(error));
    };
  }

  call<T>(msg: Request, progress?: (p: number) => void): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, progress });
      this.worker.postMessage({ id, msg });
    });
  }
}
