import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AllowlistError, compileAllowlist } from "./allowlist.ts";

export type Limits = {
  maxPendingPerQueue: number;
  maxQueues: number;
  maxWaitMs: number;
  maxCommandBytes: number;
  maxBodyBytes: number;
  historySize: number;
  outputTailBytes: number;
};

export type Timeouts = {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  killGraceMs: number;
  shutdownGraceMs: number;
};

export type Config = {
  port: number;
  cwd: string;
  allowAll: boolean;
  allowlist: string[];
  limits: Limits;
  timeouts: Timeouts;
};

export type LoadedConfig = {
  config: Config;
  token: string;
  path: string;
  fileFound: boolean;
};

export const TOKEN_ENV = "COMMAND_QUEUE_TOKEN";
export const CONFIG_ENV = "HOOQ_CONFIG";
export const MIN_TOKEN_LENGTH = 32;

export const DEFAULT_PORT = 8765;

export const DEFAULT_LIMITS: Limits = {
  maxPendingPerQueue: 100,
  maxQueues: 1000,
  maxWaitMs: 60_000,
  maxCommandBytes: 4096,
  maxBodyBytes: 16_384,
  historySize: 50,
  outputTailBytes: 4096,
};

export const DEFAULT_TIMEOUTS: Timeouts = {
  defaultTimeoutMs: 10_000,
  maxTimeoutMs: 300_000,
  killGraceMs: 2000,
  shutdownGraceMs: 5000,
};

// setTimeout が扱える最大の遅延
const MAX_TIMER_MS = 2_147_483_647;
const MAX_BYTES = 1_048_576;

const LIMIT_RANGES: Record<keyof Limits, [number, number]> = {
  maxPendingPerQueue: [1, 1_000_000],
  maxQueues: [1, 1_000_000],
  maxWaitMs: [0, MAX_TIMER_MS],
  maxCommandBytes: [1, MAX_BYTES],
  maxBodyBytes: [1, MAX_BYTES],
  historySize: [0, 100_000],
  outputTailBytes: [0, MAX_BYTES],
};

const TIMEOUT_RANGES: Record<keyof Timeouts, [number, number]> = {
  defaultTimeoutMs: [1, MAX_TIMER_MS],
  maxTimeoutMs: [1, MAX_TIMER_MS],
  killGraceMs: [0, MAX_TIMER_MS],
  shutdownGraceMs: [0, MAX_TIMER_MS],
};

export class ConfigError extends Error {}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${path} must be an object`);
  }
  return value as JsonObject;
}

function rejectUnknownKeys(
  object: JsonObject,
  known: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(object)) {
    if (!known.includes(key)) {
      throw new ConfigError(`${path}.${key} is not a known option`);
    }
  }
}

function integer(
  value: unknown,
  path: string,
  [min, max]: [number, number],
): number {
  if (!Number.isSafeInteger(value)) {
    throw new ConfigError(`${path} must be an integer`);
  }
  const n = value as number;
  if (n < min || n > max) {
    throw new ConfigError(`${path} must be between ${min} and ${max}`);
  }
  return n;
}

function parseSection<T extends Record<string, number>>(
  value: unknown,
  path: string,
  defaults: T,
  ranges: Record<keyof T, [number, number]>,
): T {
  const object = value === undefined ? {} : asObject(value, path);
  rejectUnknownKeys(object, Object.keys(defaults), path);
  const result = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof T & string)[]) {
    if (object[key] !== undefined) {
      result[key] = integer(
        object[key],
        `${path}.${key}`,
        ranges[key],
      ) as T[keyof T & string];
    }
  }
  return result;
}

function parseCwd(value: unknown, home: string): string {
  if (value === undefined) return home;
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new ConfigError("config.cwd must be an absolute path");
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(value).isDirectory();
  } catch {
    // 存在しない場合も下の検査で拒否する
  }
  if (!isDirectory) {
    throw new ConfigError(`config.cwd is not a directory: ${value}`);
  }
  return value;
}

function parseAllowlist(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    !value.every((pattern) => typeof pattern === "string")
  ) {
    throw new ConfigError("config.allowlist must be an array of strings");
  }
  return value;
}

export function parseConfig(raw: unknown, home: string): Config {
  const root = asObject(raw, "config");
  rejectUnknownKeys(
    root,
    ["port", "cwd", "allowAll", "allowlist", "limits", "timeouts"],
    "config",
  );

  if (root.allowAll !== undefined && typeof root.allowAll !== "boolean") {
    throw new ConfigError("config.allowAll must be a boolean");
  }

  const config: Config = {
    port:
      root.port === undefined
        ? DEFAULT_PORT
        : integer(root.port, "config.port", [0, 65_535]),
    cwd: parseCwd(root.cwd, home),
    allowAll: root.allowAll ?? false,
    allowlist: parseAllowlist(root.allowlist),
    limits: parseSection(
      root.limits,
      "config.limits",
      DEFAULT_LIMITS,
      LIMIT_RANGES,
    ),
    timeouts: parseSection(
      root.timeouts,
      "config.timeouts",
      DEFAULT_TIMEOUTS,
      TIMEOUT_RANGES,
    ),
  };

  if (config.timeouts.defaultTimeoutMs > config.timeouts.maxTimeoutMs) {
    throw new ConfigError(
      "config.timeouts.defaultTimeoutMs must not exceed maxTimeoutMs",
    );
  }

  try {
    compileAllowlist(config.allowlist, config.allowAll);
  } catch (error) {
    if (error instanceof AllowlistError) {
      throw new ConfigError(`config.${error.message}`);
    }
    throw error;
  }

  return config;
}

export async function loadConfig(
  env: Record<string, string | undefined>,
  home: string = homedir(),
): Promise<LoadedConfig> {
  const token = env[TOKEN_ENV];
  if (token === undefined || token.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(
      `${TOKEN_ENV} must be set to at least ${MIN_TOKEN_LENGTH} characters`,
    );
  }

  const explicitPath = env[CONFIG_ENV];
  const path = explicitPath || join(home, ".config", "hooq", "config.json");
  const file = Bun.file(path);
  const fileFound = await file.exists();
  if (!fileFound && explicitPath) {
    throw new ConfigError(`${CONFIG_ENV} points to a missing file: ${path}`);
  }

  let raw: unknown = {};
  if (fileFound) {
    try {
      raw = JSON.parse(await file.text());
    } catch (error) {
      throw new ConfigError(`${path}: ${(error as Error).message}`);
    }
  }

  return { config: parseConfig(raw, home), token, path, fileFound };
}
