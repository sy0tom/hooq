export type LogLevel = "info" | "warn" | "error";

export type Logger = (
  level: LogLevel,
  event: string,
  fields?: Record<string, unknown>,
) => void;

export const jsonLogger: Logger = (level, event, fields = {}) => {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  process.stdout.write(`${line}\n`);
};

export const noopLogger: Logger = () => {};
