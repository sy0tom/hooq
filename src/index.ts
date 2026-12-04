import { compileAllowlist } from "./allowlist.ts";
import { createApp } from "./app.ts";
import { ConfigError, loadConfig, TOKEN_ENV } from "./config.ts";
import { execute } from "./executor.ts";
import { jsonLogger as logger } from "./logger.ts";
import { QueueManager } from "./queue.ts";

function childEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key !== TOKEN_ENV && value !== undefined) result[key] = value;
  }
  return result;
}

async function main(): Promise<void> {
  let loaded;
  try {
    loaded = await loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger("error", "config_error", { message: error.message });
      process.exit(1);
    }
    throw error;
  }
  const { config, token } = loaded;

  if (!loaded.fileFound) {
    logger("warn", "config_not_found", {
      path: loaded.path,
      message: "Using defaults. All commands are denied.",
    });
  }
  if (config.allowAll) {
    logger("warn", "allow_all_enabled", {
      message: "allowAll is true. Every command is allowed.",
    });
  }

  const allowlist = compileAllowlist(config.allowlist, config.allowAll);
  const env = childEnv(process.env);
  const queue = new QueueManager({
    maxPendingPerQueue: config.limits.maxPendingPerQueue,
    maxQueues: config.limits.maxQueues,
    historySize: config.limits.historySize,
    logger,
    run: (message) =>
      execute({
        command: message.command,
        timeoutMs: message.timeoutMs,
        killGraceMs: config.timeouts.killGraceMs,
        cwd: config.cwd,
        env,
        outputTailBytes: config.limits.outputTailBytes,
      }),
  });

  let shuttingDown = false;
  let port = config.port;
  const app = createApp({
    config,
    token,
    allowlist,
    queue,
    logger,
    port: () => port,
    isShuttingDown: () => shuttingDown,
  });

  let server;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: config.port,
      fetch: app.fetch,
    });
  } catch (error) {
    logger("error", "listen_failed", {
      port: config.port,
      message: (error as Error).message,
    });
    process.exit(1);
  }
  port = server.port ?? config.port;

  logger("info", "server_started", {
    port,
    configPath: loaded.path,
    cwd: config.cwd,
    allowAll: config.allowAll,
    patterns: allowlist.size,
  });

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger("info", "server_stopping", { signal });
    const discarded = await queue.shutdown(config.timeouts.shutdownGraceMs);
    await server.stop();
    logger("info", "server_stopped", { discarded });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

await main();
