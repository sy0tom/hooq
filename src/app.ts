import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Allowlist } from "./allowlist.ts";
import type { Config } from "./config.ts";
import type { Logger } from "./logger.ts";
import type { Message, QueueManager } from "./queue.ts";

export type AppOptions = {
  config: Config;
  token: string;
  allowlist: Allowlist;
  queue: QueueManager;
  logger: Logger;
  port: () => number;
  isShuttingDown: () => boolean;
};

export type ErrorCode =
  | "INVALID_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN_HOST"
  | "COMMAND_NOT_ALLOWED"
  | "PAYLOAD_TOO_LARGE"
  | "QUEUE_FULL"
  | "SHUTTING_DOWN"
  | "NOT_FOUND"
  | "METHOD_NOT_ALLOWED"
  | "INTERNAL_ERROR";

export const QUEUE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const REQUEST_FIELDS = ["queueId", "command", "waitMs", "timeoutMs"];

type EnqueueInput = Pick<
  Message,
  "queueId" | "command" | "waitMs" | "timeoutMs"
>;

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function sha256(value: string): Buffer {
  return new Bun.CryptoHasher("sha256").update(value).digest();
}

function isIntegerInRange(value: unknown, min: number, max: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= min &&
    (value as number) <= max
  );
}

export function parseEnqueueRequest(
  input: unknown,
  config: Config,
): Parsed<EnqueueInput> {
  const { limits, timeouts } = config;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, message: "body must be a JSON object" };
  }
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!REQUEST_FIELDS.includes(key)) {
      return { ok: false, message: `unknown field: ${key}` };
    }
  }

  const { queueId, command, waitMs, timeoutMs } = body;
  if (typeof queueId !== "string" || !QUEUE_ID_PATTERN.test(queueId)) {
    return {
      ok: false,
      message: `queueId must match ${QUEUE_ID_PATTERN.source}`,
    };
  }
  if (typeof command !== "string" || command.length === 0) {
    return { ok: false, message: "command must be a non-empty string" };
  }
  if (Buffer.byteLength(command, "utf8") > limits.maxCommandBytes) {
    return {
      ok: false,
      message: `command must not exceed ${limits.maxCommandBytes} bytes`,
    };
  }
  if (command.includes("\0")) {
    return { ok: false, message: "command must not contain NUL" };
  }
  if (waitMs !== undefined && !isIntegerInRange(waitMs, 0, limits.maxWaitMs)) {
    return {
      ok: false,
      message: `waitMs must be an integer between 0 and ${limits.maxWaitMs}`,
    };
  }
  if (
    timeoutMs !== undefined &&
    !isIntegerInRange(timeoutMs, 1, timeouts.maxTimeoutMs)
  ) {
    return {
      ok: false,
      message: `timeoutMs must be an integer between 1 and ${timeouts.maxTimeoutMs}`,
    };
  }

  return {
    ok: true,
    value: {
      queueId,
      command,
      waitMs: (waitMs as number | undefined) ?? 0,
      timeoutMs: (timeoutMs as number | undefined) ?? timeouts.defaultTimeoutMs,
    },
  };
}

/** 上限を超えたら読むのをやめて null を返す。 */
async function readBody(
  request: Request,
  limit: number,
): Promise<Uint8Array | null> {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > limit) return null;
  if (request.body === null) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function createApp(options: AppOptions): Hono {
  const { config, allowlist, queue, logger } = options;
  const expectedToken = sha256(options.token);
  const app = new Hono();

  const fail = (
    c: Context,
    status: ContentfulStatusCode,
    code: ErrorCode,
    message: string,
    fields: Record<string, unknown> = {},
  ) => {
    logger("warn", "message_rejected", {
      method: c.req.method,
      path: c.req.path,
      status,
      code,
      ...fields,
    });
    return c.json({ error: { code, message } }, status);
  };

  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    const port = options.port();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return fail(c, 403, "FORBIDDEN_HOST", "Host header is not allowed");
    }
    await next();
  });

  app.use("*", async (c, next) => {
    if (c.req.path === "/health") return next();
    const match = c.req.header("authorization")?.match(/^Bearer (.+)$/i);
    if (
      match?.[1] === undefined ||
      !timingSafeEqual(sha256(match[1]), expectedToken)
    ) {
      return fail(c, 401, "UNAUTHORIZED", "Missing or invalid bearer token");
    }
    await next();
  });

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.post("/queue", async (c) => {
    if (options.isShuttingDown()) {
      return fail(c, 503, "SHUTTING_DOWN", "Server is shutting down");
    }

    const body = await readBody(c.req.raw, config.limits.maxBodyBytes);
    if (body === null) {
      return fail(
        c,
        413,
        "PAYLOAD_TOO_LARGE",
        `Body must not exceed ${config.limits.maxBodyBytes} bytes`,
      );
    }

    const contentType = c.req.header("content-type") ?? "";
    if (!/^application\/json\s*(;|$)/i.test(contentType)) {
      return fail(
        c,
        400,
        "INVALID_REQUEST",
        "Content-Type must be application/json",
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return fail(c, 400, "INVALID_REQUEST", "Body must be valid JSON");
    }

    const parsed = parseEnqueueRequest(json, config);
    if (!parsed.ok) {
      return fail(c, 400, "INVALID_REQUEST", parsed.message);
    }
    const input = parsed.value;

    if (!allowlist.isAllowed(input.command)) {
      return fail(
        c,
        403,
        "COMMAND_NOT_ALLOWED",
        "Command does not match the allowlist",
        { queueId: input.queueId },
      );
    }

    const message: Message = {
      ...input,
      messageId: crypto.randomUUID(),
      enqueuedAt: new Date(),
    };
    const result = queue.enqueue(message);
    if (!result.ok) {
      if (result.reason === "closed") {
        return fail(c, 503, "SHUTTING_DOWN", "Server is shutting down");
      }
      return fail(
        c,
        429,
        "QUEUE_FULL",
        result.reason === "pending_limit"
          ? `Queue has reached ${config.limits.maxPendingPerQueue} pending messages`
          : `Number of queues has reached ${config.limits.maxQueues}`,
        { queueId: input.queueId },
      );
    }

    logger("info", "message_enqueued", {
      messageId: message.messageId,
      queueId: message.queueId,
      command: message.command,
      waitMs: message.waitMs,
      timeoutMs: message.timeoutMs,
      position: result.position,
    });
    return c.json(
      {
        messageId: message.messageId,
        queueId: message.queueId,
        position: result.position,
      },
      202,
    );
  });

  app.get("/queue", (c) => c.json(queue.status()));

  app.get("/queue/:queueId", (c) => {
    const queueId = c.req.param("queueId");
    if (!QUEUE_ID_PATTERN.test(queueId)) {
      return fail(
        c,
        400,
        "INVALID_REQUEST",
        `queueId must match ${QUEUE_ID_PATTERN.source}`,
      );
    }
    return c.json(queue.status(queueId));
  });

  for (const path of ["/health", "/queue", "/queue/:queueId"]) {
    app.all(path, (c) =>
      fail(c, 405, "METHOD_NOT_ALLOWED", "Method is not allowed"),
    );
  }

  app.notFound((c) => fail(c, 404, "NOT_FOUND", "Not found"));

  app.onError((error, c) => {
    logger("error", "internal_error", { message: error.message });
    return c.json(
      { error: { code: "INTERNAL_ERROR", message: "Internal server error" } },
      500,
    );
  });

  return app;
}
