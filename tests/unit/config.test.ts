import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  DEFAULT_LIMITS,
  DEFAULT_TIMEOUTS,
  loadConfig,
  parseConfig,
} from "../../src/config.ts";

const home = mkdtempSync(join(tmpdir(), "hooq-config-"));
const token = "x".repeat(32);

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("parseConfig", () => {
  test("fills defaults", () => {
    expect(parseConfig({}, home)).toEqual({
      port: 8765,
      cwd: home,
      allowAll: false,
      allowlist: [],
      limits: DEFAULT_LIMITS,
      timeouts: DEFAULT_TIMEOUTS,
    });
  });

  test("overrides nested values", () => {
    const config = parseConfig(
      { limits: { maxQueues: 5 }, timeouts: { defaultTimeoutMs: 1000 } },
      home,
    );
    expect(config.limits.maxQueues).toBe(5);
    expect(config.limits.maxPendingPerQueue).toBe(100);
    expect(config.timeouts.defaultTimeoutMs).toBe(1000);
  });

  test.each([
    ["unknown top-level key", { prot: 1 }],
    ["unknown nested key", { limits: { maxQueue: 1 } }],
    ["port out of range", { port: 70000 }],
    ["non-integer limit", { limits: { maxQueues: 1.5 } }],
    ["string limit", { limits: { maxQueues: "1" } }],
    ["non-boolean allowAll", { allowAll: "true" }],
    ["relative cwd", { cwd: "tmp" }],
    ["missing cwd", { cwd: "/nonexistent/hooq" }],
    ["non-array allowlist", { allowlist: "echo" }],
    ["invalid pattern", { allowlist: ["[a-"] }],
    ["lookaround pattern", { allowlist: ["a(?=b)"] }],
    [
      "default above max",
      { timeouts: { defaultTimeoutMs: 10, maxTimeoutMs: 5 } },
    ],
    ["non-object root", []],
  ])("rejects %s", (_, raw) => {
    expect(() => parseConfig(raw, home)).toThrow(ConfigError);
  });
});

describe("loadConfig", () => {
  test("rejects a missing token", async () => {
    await expect(loadConfig({}, home)).rejects.toThrow(ConfigError);
  });

  test("rejects a short token", async () => {
    await expect(
      loadConfig({ COMMAND_QUEUE_TOKEN: "x".repeat(31) }, home),
    ).rejects.toThrow(ConfigError);
  });

  test("uses defaults when the default file is missing", async () => {
    const loaded = await loadConfig({ COMMAND_QUEUE_TOKEN: token }, home);
    expect(loaded.fileFound).toBe(false);
    expect(loaded.config.allowlist).toEqual([]);
    expect(loaded.path).toBe(join(home, ".config", "hooq", "config.json"));
  });

  test("rejects an explicit path that does not exist", async () => {
    await expect(
      loadConfig(
        { COMMAND_QUEUE_TOKEN: token, HOOQ_CONFIG: join(home, "none.json") },
        home,
      ),
    ).rejects.toThrow(ConfigError);
  });

  test("reads the file from HOOQ_CONFIG", async () => {
    const path = join(home, "config.json");
    await Bun.write(path, JSON.stringify({ port: 9000 }));
    const loaded = await loadConfig(
      { COMMAND_QUEUE_TOKEN: token, HOOQ_CONFIG: path },
      home,
    );
    expect(loaded.fileFound).toBe(true);
    expect(loaded.config.port).toBe(9000);
    expect(loaded.token).toBe(token);
  });

  test("rejects invalid JSON", async () => {
    const path = join(home, "broken.json");
    await Bun.write(path, "{");
    await expect(
      loadConfig({ COMMAND_QUEUE_TOKEN: token, HOOQ_CONFIG: path }, home),
    ).rejects.toThrow(ConfigError);
  });
});
