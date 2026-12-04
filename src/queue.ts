import {
  spawnErrorResult,
  type ExecResult,
  type Execution,
} from "./executor.ts";
import type { Logger } from "./logger.ts";

export type Message = {
  messageId: string;
  queueId: string;
  command: string;
  waitMs: number;
  timeoutMs: number;
  enqueuedAt: Date;
};

export type Runner = (message: Message) => Execution;

export type QueueManagerOptions = {
  maxPendingPerQueue: number;
  maxQueues: number;
  historySize: number;
  run: Runner;
  logger: Logger;
};

export type EnqueueResult =
  | { ok: true; position: number }
  | { ok: false; reason: "pending_limit" | "queue_limit" | "closed" };

export type HistoryEntry = {
  messageId: string;
  queueId: string;
  command: string;
  status: ExecResult["status"];
  exitCode: number | null;
  signal: string | null;
  enqueuedAt: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};

export type CurrentView = {
  messageId: string;
  command: string;
  phase: "waiting" | "running";
  enqueuedAt: string;
  startedAt: string | null;
};

export type QueueView = {
  queueId: string;
  pendingCount: number;
  current: CurrentView | null;
};

export type StatusView = {
  queues: QueueView[];
  history: HistoryEntry[];
};

type Current = {
  message: Message;
  phase: "waiting" | "running";
  startedAt: Date | null;
  execution: Execution | null;
  cancelWait: (() => void) | null;
};

type QueueState = {
  pending: Message[];
  current: Current | null;
};

function delay(ms: number): { promise: Promise<void>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

export class QueueManager {
  readonly #options: QueueManagerOptions;
  readonly #queues = new Map<string, QueueState>();
  readonly #history: HistoryEntry[] = [];
  readonly #loops = new Set<Promise<void>>();
  #closed = false;

  constructor(options: QueueManagerOptions) {
    this.#options = options;
  }

  enqueue(message: Message): EnqueueResult {
    if (this.#closed) return { ok: false, reason: "closed" };

    let state = this.#queues.get(message.queueId);
    if (state === undefined) {
      if (this.#queues.size >= this.#options.maxQueues) {
        return { ok: false, reason: "queue_limit" };
      }
      state = { pending: [], current: null };
      this.#queues.set(message.queueId, state);
    }
    if (state.pending.length >= this.#options.maxPendingPerQueue) {
      return { ok: false, reason: "pending_limit" };
    }

    state.pending.push(message);
    const position = state.pending.length;
    if (state.current === null) this.#startLoop(message.queueId, state);
    return { ok: true, position };
  }

  status(queueId?: string): StatusView {
    const entries: [string, QueueState][] =
      queueId === undefined
        ? [...this.#queues]
        : this.#queues.has(queueId)
          ? [[queueId, this.#queues.get(queueId)!]]
          : [];
    return {
      queues: entries.map(([id, state]) => ({
        queueId: id,
        pendingCount: state.pending.length,
        current: state.current && {
          messageId: state.current.message.messageId,
          command: state.current.message.command,
          phase: state.current.phase,
          enqueuedAt: state.current.message.enqueuedAt.toISOString(),
          startedAt: state.current.startedAt?.toISOString() ?? null,
        },
      })),
      history: this.#history
        .filter((entry) => queueId === undefined || entry.queueId === queueId)
        .reverse(),
    };
  }

  /**
   * 新規の登録を止め、待機中のメッセージを破棄する。
   * 実行中のコマンドを最大 graceMs 待ち、残りは止める。
   * 破棄したメッセージの件数を返す。
   */
  async shutdown(graceMs: number): Promise<number> {
    this.#closed = true;
    let discarded = 0;
    const running: Execution[] = [];
    for (const state of this.#queues.values()) {
      discarded += state.pending.length;
      state.pending.length = 0;
      const current = state.current;
      if (current?.execution) {
        running.push(current.execution);
      } else if (current) {
        discarded++;
        current.cancelWait?.();
      }
    }

    const grace = delay(graceMs);
    const finished = await Promise.race([
      Promise.all(running.map((e) => e.result.catch(() => {}))).then(
        () => true,
      ),
      grace.promise.then(() => false),
    ]);
    grace.cancel();
    if (!finished) await Promise.all(running.map((e) => e.terminate()));
    await Promise.all(this.#loops);
    return discarded;
  }

  #startLoop(queueId: string, state: QueueState): void {
    const loop = this.#runLoop(queueId, state).finally(() => {
      this.#loops.delete(loop);
    });
    this.#loops.add(loop);
  }

  async #runLoop(queueId: string, state: QueueState): Promise<void> {
    // 最初の await までは同期的に進むため、登録直後に current が設定される
    for (
      let message = state.pending.shift();
      message !== undefined && !this.#closed;
      message = state.pending.shift()
    ) {
      const current: Current = {
        message,
        phase: "waiting",
        startedAt: null,
        execution: null,
        cancelWait: null,
      };
      state.current = current;

      const waited = await this.#wait(current, message.waitMs);
      if (!waited || this.#closed) break;

      current.phase = "running";
      current.startedAt = new Date();
      this.#options.logger("info", "command_started", {
        messageId: message.messageId,
        queueId,
        command: message.command,
      });

      let result: ExecResult;
      try {
        current.execution = this.#options.run(message);
        result = await current.execution.result;
      } catch (error) {
        result = spawnErrorResult(current.startedAt, error);
      }
      const entry = this.#record(message, result);
      this.#options.logger(
        result.status === "succeeded" ? "info" : "warn",
        "command_finished",
        entry,
      );
    }
    state.current = null;
    if (this.#queues.get(queueId) === state) this.#queues.delete(queueId);
  }

  #wait(current: Current, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        current.cancelWait = null;
        resolve(true);
      }, ms);
      current.cancelWait = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
  }

  #record(message: Message, result: ExecResult): HistoryEntry {
    const entry: HistoryEntry = {
      messageId: message.messageId,
      queueId: message.queueId,
      command: message.command,
      status: result.status,
      exitCode: result.exitCode,
      signal: result.signal,
      enqueuedAt: message.enqueuedAt.toISOString(),
      startedAt: result.startedAt.toISOString(),
      finishedAt: result.finishedAt.toISOString(),
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
    };
    this.#history.push(entry);
    while (this.#history.length > this.#options.historySize) {
      this.#history.shift();
    }
    return entry;
  }
}
