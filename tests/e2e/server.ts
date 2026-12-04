import type { Subprocess } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TOKEN = "e2e-token-0123456789abcdef0123456789";

// Rust 版などを試すときは、サーバーの起動コマンドを差し替える
const SERVER_CMD = process.env.HOOQ_SERVER_CMD ?? "bun src/index.ts";

export type TestServer = {
  port: number;
  url(path: string): string;
  request(path: string, init?: RequestInit): Promise<Response>;
  enqueue(body: unknown): Promise<Response>;
  history(queueId: string): Promise<HistoryEntry[]>;
  waitForHistory(queueId: string, count: number): Promise<HistoryEntry[]>;
  output(): string;
  process: Subprocess;
  stop(): Promise<void>;
};

export type HistoryEntry = {
  messageId: string;
  queueId: string;
  command: string;
  status: string;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  finishedAt: string;
  stdout: string;
  stderr: string;
};

function freePort(): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = server.port!;
  server.stop(true);
  return port;
}

async function collect(stream: ReadableStream<Uint8Array>, sink: string[]) {
  const decoder = new TextDecoder();
  for await (const chunk of stream) sink.push(decoder.decode(chunk));
}

export async function startServer(config: object): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), "hooq-e2e-"));
  const port = freePort();
  const configPath = join(dir, "config.json");
  await Bun.write(configPath, JSON.stringify({ ...config, port }));

  const proc = Bun.spawn(["/bin/sh", "-c", `exec ${SERVER_CMD}`], {
    env: {
      ...process.env,
      COMMAND_QUEUE_TOKEN: TOKEN,
      HOOQ_CONFIG: configPath,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const logs: string[] = [];
  void collect(proc.stdout, logs);
  void collect(proc.stderr, logs);

  const base = `http://127.0.0.1:${port}`;
  const url = (path: string) => `${base}${path}`;
  const request = (path: string, init: RequestInit = {}) =>
    fetch(url(path), {
      ...init,
      headers: { Authorization: `Bearer ${TOKEN}`, ...init.headers },
    });

  const history = async (queueId: string) => {
    const response = await request(`/queue/${queueId}`);
    return ((await response.json()) as { history: HistoryEntry[] }).history;
  };

  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      if ((await fetch(url("/health"))).ok) break;
    } catch {
      // まだ待ち受けていない
    }
    if (Date.now() > deadline || proc.exitCode !== null) {
      proc.kill();
      throw new Error(`server did not start:\n${logs.join("")}`);
    }
    await Bun.sleep(50);
  }

  return {
    port,
    url,
    request,
    enqueue: (body) =>
      request("/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    history,
    waitForHistory: async (queueId, count) => {
      const until = Date.now() + 10_000;
      for (;;) {
        const entries = await history(queueId);
        if (entries.length >= count) return entries;
        if (Date.now() > until) {
          throw new Error(
            `history of ${queueId} has ${entries.length} entries`,
          );
        }
        await Bun.sleep(50);
      }
    },
    output: () => logs.join(""),
    process: proc,
    stop: async () => {
      proc.kill("SIGTERM");
      await proc.exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
