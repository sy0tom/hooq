import { constants } from "node:os";

export type ExecStatus = "succeeded" | "failed" | "timed_out" | "spawn_error";

export type ExecResult = {
  status: ExecStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};

export type ExecOptions = {
  command: string;
  timeoutMs: number;
  killGraceMs: number;
  cwd: string;
  env: Record<string, string>;
  outputTailBytes: number;
};

export type Execution = {
  result: Promise<ExecResult>;
  /** プロセスグループに SIGTERM、猶予後に SIGKILL を送り、終了を待つ。 */
  terminate(): Promise<void>;
};

// シェルの終了後、バックグラウンドの子プロセスがパイプを開いたままでも
// 出力の読み取りを打ち切るまでの時間
const STREAM_DRAIN_MS = 100;

export function spawnErrorResult(startedAt: Date, error: unknown): ExecResult {
  const finishedAt = new Date();
  return {
    status: "spawn_error",
    exitCode: null,
    signal: null,
    startedAt,
    finishedAt,
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function signalName(signal: string | number | null): string | null {
  if (typeof signal !== "number") return signal;
  const entry = Object.entries(constants.signals).find(([, n]) => n === signal);
  return entry?.[0] ?? String(signal);
}

type Tail = { text: string; truncated: boolean };

function readTail(stream: ReadableStream<Uint8Array>, limit: number) {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  const reader = stream.getReader();
  const done = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        total += value.byteLength;
        chunks.push(value);
        kept += value.byteLength;
        while (chunks.length > 0 && kept - chunks[0]!.byteLength >= limit) {
          kept -= chunks.shift()!.byteLength;
        }
      }
    } catch {
      // 読み取りの失敗は、それまでに読めた分で結果を作る
    }
  })();

  return async (drainMs: number): Promise<Tail> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      done.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), drainMs);
      }),
    ]);
    clearTimeout(timer);
    if (!drained) await reader.cancel().catch(() => {});
    const all = Buffer.concat(chunks);
    const tail = all.subarray(Math.max(0, all.byteLength - limit));
    return { text: new TextDecoder().decode(tail), truncated: total > limit };
  };
}

export function execute(options: ExecOptions): Execution {
  const startedAt = new Date();
  let proc;
  try {
    proc = Bun.spawn(["/bin/sh", "-c", options.command], {
      cwd: options.cwd,
      env: options.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error) {
    return {
      result: Promise.resolve(spawnErrorResult(startedAt, error)),
      terminate: async () => {},
    };
  }

  const pid = proc.pid;
  let exited = false;
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const signalGroup = (signal: NodeJS.Signals) => {
    if (exited) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // すでにグループが消えている
    }
  };

  const stop = () => {
    signalGroup("SIGTERM");
    killTimer ??= setTimeout(() => signalGroup("SIGKILL"), options.killGraceMs);
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);

  const stdout = readTail(proc.stdout, options.outputTailBytes);
  const stderr = readTail(proc.stderr, options.outputTailBytes);

  const result = (async (): Promise<ExecResult> => {
    await proc.exited;
    exited = true;
    clearTimeout(timeoutTimer);
    clearTimeout(killTimer);
    const finishedAt = new Date();
    const [out, err] = await Promise.all([
      stdout(STREAM_DRAIN_MS),
      stderr(STREAM_DRAIN_MS),
    ]);
    const exitCode = proc.exitCode;
    let status: ExecStatus = "failed";
    if (timedOut) status = "timed_out";
    else if (exitCode === 0) status = "succeeded";
    return {
      status,
      exitCode,
      signal: signalName(proc.signalCode),
      startedAt,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      stdout: out.text,
      stderr: err.text,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
    };
  })();

  return {
    result,
    terminate: async () => {
      stop();
      await result;
    },
  };
}
