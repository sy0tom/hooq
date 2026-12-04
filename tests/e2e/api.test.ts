import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startServer, TOKEN, type TestServer } from "./server.ts";

const MAX_PENDING = 3;

let server: TestServer;
let sequence = 0;
const queueId = (name: string) => `${name}-${++sequence}`;

beforeAll(async () => {
  server = await startServer({
    allowlist: [
      "echo [A-Za-z0-9 ]*",
      "sleep [0-9.]+",
      "exit [0-9]+",
      "printenv [A-Z_]+",
    ],
    limits: { maxPendingPerQueue: MAX_PENDING },
  });
});

afterAll(async () => {
  await server.stop();
});

describe("health", () => {
  test("responds without a token", async () => {
    const response = await fetch(server.url("/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });
});

describe("enqueue", () => {
  test("accepts a message with 202", async () => {
    const id = queueId("accept");
    const response = await server.enqueue({
      queueId: id,
      command: "echo hello",
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.queueId).toBe(id);
    expect(body.position).toBe(1);
    expect(body.messageId).toMatch(/^[0-9a-f-]{36}$/);

    const [entry] = await server.waitForHistory(id, 1);
    expect(entry).toMatchObject({
      status: "succeeded",
      exitCode: 0,
      stdout: "hello\n",
    });
  });

  test("returns before the command finishes", async () => {
    const started = performance.now();
    const response = await server.enqueue({
      queueId: queueId("async"),
      command: "sleep 2",
    });
    expect(response.status).toBe(202);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("does not pass the token to commands", async () => {
    const id = queueId("env");
    await server.enqueue({
      queueId: id,
      command: "printenv COMMAND_QUEUE_TOKEN",
    });
    const [entry] = await server.waitForHistory(id, 1);
    expect(entry!.status).toBe("failed");
    expect(entry!.stdout).not.toContain(TOKEN);
  });
});

describe("ordering", () => {
  test("runs one queue in order with the wait between commands", async () => {
    const id = queueId("order");
    const waitMs = 300;
    const ids: string[] = [];
    for (const word of ["first", "second", "third"]) {
      const response = await server.enqueue({
        queueId: id,
        command: `echo ${word}`,
        waitMs,
      });
      ids.push(((await response.json()) as { messageId: string }).messageId);
    }

    const history = (await server.waitForHistory(id, 3)).reverse();
    expect(history.map((h) => h.messageId)).toEqual(ids);
    expect(history.map((h) => h.stdout)).toEqual([
      "first\n",
      "second\n",
      "third\n",
    ]);
    for (let i = 1; i < history.length; i++) {
      const gap =
        Date.parse(history[i]!.startedAt) -
        Date.parse(history[i - 1]!.finishedAt);
      expect(gap).toBeGreaterThanOrEqual(waitMs - 10);
    }
  });

  test("does not block other queues", async () => {
    const slow = queueId("slow");
    const fast = queueId("fast");
    await server.enqueue({ queueId: slow, command: "sleep 3" });
    await server.enqueue({ queueId: fast, command: "echo fast" });

    const started = performance.now();
    await server.waitForHistory(fast, 1);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(await server.history(slow)).toEqual([]);
  });

  test("keeps running after failures and timeouts", async () => {
    const id = queueId("resilient");
    await server.enqueue({ queueId: id, command: "exit 1" });
    await server.enqueue({ queueId: id, command: "sleep 30", timeoutMs: 300 });
    await server.enqueue({ queueId: id, command: "echo after" });

    const history = (await server.waitForHistory(id, 3)).reverse();
    expect(history.map((h) => h.status)).toEqual([
      "failed",
      "timed_out",
      "succeeded",
    ]);
    expect(history[1]!.signal).toBe("SIGTERM");
  });
});

describe("status", () => {
  test("shows pending count and the running message", async () => {
    const id = queueId("status");
    await server.enqueue({ queueId: id, command: "sleep 1" });
    await server.enqueue({ queueId: id, command: "echo a" });
    await server.enqueue({ queueId: id, command: "echo b" });
    await Bun.sleep(100);

    const response = await server.request(`/queue/${id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      queues: { queueId: string; pendingCount: number; current: unknown }[];
    };
    expect(body.queues).toHaveLength(1);
    expect(body.queues[0]).toMatchObject({
      queueId: id,
      pendingCount: 2,
      current: { command: "sleep 1", phase: "running" },
    });

    const all = (await (await server.request("/queue")).json()) as {
      queues: { queueId: string }[];
    };
    expect(all.queues.map((q) => q.queueId)).toContain(id);
  });

  test("returns an empty state for an unknown queue", async () => {
    const response = await server.request("/queue/unknown-queue");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ queues: [], history: [] });
  });
});

describe("rejections", () => {
  const post = (body: string, headers: Record<string, string> = {}) =>
    server.request("/queue", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    });

  async function expectError(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe(code);
  }

  test("rejects a missing token", async () => {
    const response = await fetch(server.url("/queue"));
    await expectError(response, 401, "UNAUTHORIZED");
  });

  test("rejects a wrong token", async () => {
    const response = await fetch(server.url("/queue"), {
      headers: { Authorization: "Bearer wrong" },
    });
    await expectError(response, 401, "UNAUTHORIZED");
  });

  test("rejects a foreign Host header", async () => {
    const response = await fetch(server.url("/health"), {
      headers: { Host: "evil.example" },
    });
    await expectError(response, 403, "FORBIDDEN_HOST");
  });

  test("accepts localhost as Host", async () => {
    const response = await fetch(server.url("/health"), {
      headers: { Host: `localhost:${server.port}` },
    });
    expect(response.status).toBe(200);
  });

  test.each([
    ["invalid JSON", "{"],
    ["a non-object body", "[]"],
    ["a missing command", JSON.stringify({ queueId: "q" })],
    [
      "an invalid queueId",
      JSON.stringify({ queueId: "a b", command: "echo a" }),
    ],
    [
      "an unknown field",
      JSON.stringify({ queueId: "q", command: "echo a", extra: 1 }),
    ],
    [
      "a negative waitMs",
      JSON.stringify({ queueId: "q", command: "echo a", waitMs: -1 }),
    ],
    [
      "a waitMs above the limit",
      JSON.stringify({ queueId: "q", command: "echo a", waitMs: 60001 }),
    ],
    [
      "a timeoutMs above the limit",
      JSON.stringify({ queueId: "q", command: "echo a", timeoutMs: 300001 }),
    ],
    [
      "a too long command",
      JSON.stringify({ queueId: "q", command: "a".repeat(4097) }),
    ],
  ])("rejects %s", async (_, body) => {
    await expectError(await post(body), 400, "INVALID_REQUEST");
  });

  test("rejects a wrong Content-Type", async () => {
    const response = await post(
      JSON.stringify({ queueId: "q", command: "echo a" }),
      {
        "Content-Type": "text/plain",
      },
    );
    await expectError(response, 400, "INVALID_REQUEST");
  });

  test("rejects a too large body", async () => {
    const body = JSON.stringify({
      queueId: "q",
      command: "echo a",
      pad: "x".repeat(17000),
    });
    await expectError(await post(body), 413, "PAYLOAD_TOO_LARGE");
  });

  test.each(["rm -rf /tmp/hooq", "echo a; rm x", "echo $(id)", "echo a\nrm x"])(
    "rejects a command outside the allowlist: %p",
    async (command) => {
      const response = await server.enqueue({ queueId: "q", command });
      await expectError(response, 403, "COMMAND_NOT_ALLOWED");
    },
  );

  test("rejects messages beyond the pending limit", async () => {
    const id = queueId("full");
    expect(
      (await server.enqueue({ queueId: id, command: "sleep 1" })).status,
    ).toBe(202);
    for (let i = 0; i < MAX_PENDING; i++) {
      expect(
        (await server.enqueue({ queueId: id, command: "echo a" })).status,
      ).toBe(202);
    }
    const response = await server.enqueue({ queueId: id, command: "echo a" });
    await expectError(response, 429, "QUEUE_FULL");
  });

  test("returns 404 for an unknown path", async () => {
    await expectError(await server.request("/nope"), 404, "NOT_FOUND");
  });

  test("returns 405 for an unsupported method", async () => {
    const response = await server.request("/queue", { method: "DELETE" });
    await expectError(response, 405, "METHOD_NOT_ALLOWED");
  });

  test("rejects an invalid queueId in the path", async () => {
    const response = await server.request("/queue/a%20b");
    await expectError(response, 400, "INVALID_REQUEST");
  });
});
