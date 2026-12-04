import { expect, test } from "bun:test";
import { startServer } from "./server.ts";

test("SIGTERM stops running commands and exits", async () => {
  const server = await startServer({
    allowlist: ["sleep [0-9]+"],
    timeouts: { shutdownGraceMs: 300, killGraceMs: 300 },
  });
  await server.enqueue({ queueId: "a", command: "sleep 30", timeoutMs: 60000 });
  await server.enqueue({ queueId: "a", command: "sleep 1" });
  await Bun.sleep(100);

  const started = performance.now();
  await server.stop();
  expect(performance.now() - started).toBeLessThan(3000);
  expect(server.process.exitCode).toBe(0);

  const stopped = server
    .output()
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as { event: string; discarded?: number })
    .find((entry) => entry.event === "server_stopped");
  expect(stopped?.discarded).toBe(1);
});
