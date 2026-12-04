import { describe, expect, test } from "bun:test";
import type { ExecResult, Execution } from "../../src/executor.ts";
import { noopLogger } from "../../src/logger.ts";
import {
  QueueManager,
  type Message,
  type QueueManagerOptions,
} from "../../src/queue.ts";

type Run = { message: Message; startedAt: number; finishedAt?: number };

/** `sleep:<ms>` を ms だけ実行し、`fail` を終了コード 1 にする偽の実行関数。 */
function fakeRunner() {
  const runs: Run[] = [];
  const run = (message: Message): Execution => {
    const record: Run = { message, startedAt: performance.now() };
    runs.push(record);
    const ms = Number(message.command.match(/^sleep:(\d+)$/)?.[1] ?? 0);
    let finish: () => void = () => {};
    const result = new Promise<ExecResult>((resolve) => {
      const startedAt = new Date();
      finish = () => {
        record.finishedAt ??= performance.now();
        const ok = message.command !== "fail";
        resolve({
          status: ok ? "succeeded" : "failed",
          exitCode: ok ? 0 : 1,
          signal: null,
          startedAt,
          finishedAt: new Date(),
          durationMs: 0,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      };
      setTimeout(finish, ms);
    });
    return { result, terminate: async () => finish() };
  };
  return { runs, run };
}

let sequence = 0;
function message(queueId: string, command: string, waitMs = 0): Message {
  return {
    messageId: `m${++sequence}`,
    queueId,
    command,
    waitMs,
    timeoutMs: 1000,
    enqueuedAt: new Date(),
  };
}

function manager(overrides: Partial<QueueManagerOptions> = {}) {
  const runner = fakeRunner();
  const queue = new QueueManager({
    maxPendingPerQueue: 10,
    maxQueues: 10,
    historySize: 50,
    logger: noopLogger,
    run: runner.run,
    ...overrides,
  });
  return { queue, runs: runner.runs };
}

async function until(condition: () => boolean, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

describe("QueueManager", () => {
  test("runs messages of one queue in FIFO order, waiting each time", async () => {
    const { queue, runs } = manager();
    const messages = [
      message("a", "sleep:20", 50),
      message("a", "sleep:20", 50),
      message("a", "sleep:20", 50),
    ];
    const enqueuedAt = performance.now();
    expect(messages.map((m) => queue.enqueue(m))).toEqual([
      { ok: true, position: 1 },
      { ok: true, position: 1 },
      { ok: true, position: 2 },
    ]);

    await until(() => queue.status().history.length === 3);
    expect(runs.map((r) => r.message.messageId)).toEqual(
      messages.map((m) => m.messageId),
    );
    expect(runs[0]!.startedAt - enqueuedAt).toBeGreaterThanOrEqual(45);
    for (let i = 1; i < runs.length; i++) {
      expect(
        runs[i]!.startedAt - runs[i - 1]!.finishedAt!,
      ).toBeGreaterThanOrEqual(45);
    }
  });

  test("does not block other queues", async () => {
    const { queue, runs } = manager();
    queue.enqueue(message("slow", "sleep:300"));
    queue.enqueue(message("fast", "sleep:0"));
    await until(() =>
      queue.status("fast").history.some((h) => h.queueId === "fast"),
    );
    expect(runs.find((r) => r.message.queueId === "slow")!.finishedAt).toBe(
      undefined,
    );
  });

  test("continues after a failure and after the runner throws", async () => {
    let calls = 0;
    const runner = fakeRunner();
    const { queue } = manager({
      run: (m) => {
        calls++;
        if (m.command === "throw") throw new Error("boom");
        return runner.run(m);
      },
    });
    queue.enqueue(message("a", "fail"));
    queue.enqueue(message("a", "throw"));
    queue.enqueue(message("a", "ok"));
    await until(() => queue.status().history.length === 3);
    expect(calls).toBe(3);
    expect(queue.status().history.map((h) => h.status)).toEqual([
      "succeeded",
      "spawn_error",
      "failed",
    ]);
  });

  test("reports pending count and current phase", async () => {
    const { queue } = manager();
    queue.enqueue(message("a", "sleep:0", 100));
    queue.enqueue(message("a", "sleep:0"));
    const waiting = queue.status("a").queues[0]!;
    expect(waiting.pendingCount).toBe(1);
    expect(waiting.current?.phase).toBe("waiting");
    expect(waiting.current?.startedAt).toBeNull();

    await until(() => queue.status("a").queues.length === 0);
    expect(queue.status("a")).toMatchObject({ queues: [] });
  });

  test("shows running phase while a command runs", async () => {
    const { queue } = manager();
    queue.enqueue(message("a", "sleep:100"));
    await Bun.sleep(10);
    const current = queue.status("a").queues[0]!.current!;
    expect(current.phase).toBe("running");
    expect(current.startedAt).not.toBeNull();
  });

  test("enforces the pending limit without counting the current message", () => {
    const { queue } = manager({ maxPendingPerQueue: 2 });
    expect(queue.enqueue(message("a", "sleep:100")).ok).toBe(true);
    expect(queue.enqueue(message("a", "sleep:0")).ok).toBe(true);
    expect(queue.enqueue(message("a", "sleep:0")).ok).toBe(true);
    expect(queue.enqueue(message("a", "sleep:0"))).toEqual({
      ok: false,
      reason: "pending_limit",
    });
  });

  test("enforces the queue limit and frees empty queues", async () => {
    const { queue } = manager({ maxQueues: 1 });
    expect(queue.enqueue(message("a", "sleep:20")).ok).toBe(true);
    expect(queue.enqueue(message("b", "sleep:0"))).toEqual({
      ok: false,
      reason: "queue_limit",
    });
    await until(() => queue.status().queues.length === 0);
    expect(queue.enqueue(message("b", "sleep:0")).ok).toBe(true);
  });

  test("keeps only the latest history entries, newest first", async () => {
    const { queue } = manager({ historySize: 2 });
    const messages = ["a", "b", "c"].map((id) => message(id, "sleep:0"));
    for (const m of messages) queue.enqueue(m);
    await until(() => queue.status().queues.length === 0);
    await Bun.sleep(10);
    expect(
      queue
        .status()
        .history.map((h) => h.messageId)
        .sort(),
    ).toEqual([messages[1]!.messageId, messages[2]!.messageId].sort());
  });

  test("shutdown discards waiting messages and terminates long runs", async () => {
    const { queue, runs } = manager();
    queue.enqueue(message("a", "sleep:10000"));
    queue.enqueue(message("a", "sleep:0"));
    queue.enqueue(message("b", "sleep:0", 10000));
    await Bun.sleep(10);

    const started = performance.now();
    const discarded = await queue.shutdown(50);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(discarded).toBe(2);
    expect(runs).toHaveLength(1);
    expect(queue.enqueue(message("c", "sleep:0"))).toEqual({
      ok: false,
      reason: "closed",
    });
  });
});
