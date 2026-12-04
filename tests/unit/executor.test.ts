import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { execute, type ExecOptions } from "../../src/executor.ts";

function options(command: string, overrides: Partial<ExecOptions> = {}) {
  return {
    command,
    timeoutMs: 5000,
    killGraceMs: 200,
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    outputTailBytes: 4096,
    ...overrides,
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("execute", () => {
  test("captures output and exit code", async () => {
    const result = await execute(options("echo out; echo err >&2")).result;
    expect(result).toMatchObject({
      status: "succeeded",
      exitCode: 0,
      signal: null,
      stdout: "out\n",
      stderr: "err\n",
      stdoutTruncated: false,
    });
  });

  test("reports a non-zero exit as failed", async () => {
    const result = await execute(options("exit 3")).result;
    expect(result).toMatchObject({ status: "failed", exitCode: 3 });
  });

  test("keeps only the tail of the output", async () => {
    const result = await execute(
      options("printf 'abcdefghij'", { outputTailBytes: 4 }),
    ).result;
    expect(result.stdout).toBe("ghij");
    expect(result.stdoutTruncated).toBe(true);
  });

  test("runs with the given cwd and env", async () => {
    const result = await execute(
      options('pwd; printf "%s" "$HOOQ_TEST"', {
        cwd: "/",
        env: { HOOQ_TEST: "value", PATH: "/usr/bin:/bin" },
      }),
    ).result;
    expect(result.stdout).toBe("/\nvalue");
  });

  test("kills the whole process group on timeout", async () => {
    const result = await execute(
      options("sleep 30 & echo $!; wait", { timeoutMs: 200 }),
    ).result;
    expect(result.status).toBe("timed_out");
    expect(result.signal).toBe("SIGTERM");
    expect(result.durationMs).toBeLessThan(2000);
    const child = Number(result.stdout.trim());
    await Bun.sleep(50);
    expect(isAlive(child)).toBe(false);
  });

  test("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const result = await execute(
      options("trap '' TERM; sleep 30", { timeoutMs: 100, killGraceMs: 100 }),
    ).result;
    expect(result.status).toBe("timed_out");
    expect(result.signal).toBe("SIGKILL");
  });

  test("does not wait for background children holding the pipe", async () => {
    const started = performance.now();
    const result = await execute(options("(sleep 2 &); echo done")).result;
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result).toMatchObject({ status: "succeeded", stdout: "done\n" });
  });

  test("reports spawn errors", async () => {
    const result = await execute(
      options("echo hi", { cwd: "/nonexistent/hooq" }),
    ).result;
    expect(result.status).toBe("spawn_error");
    expect(result.stderr).not.toBe("");
  });

  test("terminate stops a running command", async () => {
    const execution = execute(options("sleep 30"));
    await Bun.sleep(50);
    await execution.terminate();
    expect((await execution.result).signal).toBe("SIGTERM");
  });
});
