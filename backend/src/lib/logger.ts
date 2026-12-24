import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Minimal structured logger. Request middleware and jobs write one JSON line
 * per event; tests replace this module with a spy.
 */
type LogFn = (message: unknown, ...args: unknown[]) => void;

interface LogContext {
  correlationId?: string;
}

const contextStore = new AsyncLocalStorage<LogContext>();

export function runWithContext<T>(context: LogContext, fn: () => T): T {
  return contextStore.run(context, fn);
}

export function getCorrelationId(): string | undefined {
  return contextStore.getStore()?.correlationId;
}

function serializeError(err: Error): Record<string, unknown> {
  return {
    name: err.name,
    message: err.message,
    ...(err.stack ? { stack: err.stack } : {}),
  };
}

function normalizeMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    out[key] = value instanceof Error ? serializeError(value) : value;
  }
  return out;
}

export function formatLogEntry(
  level: "info" | "warn" | "error",
  message: string,
  meta: Record<string, unknown> = {},
): Record<string, unknown> {
  const normalized = normalizeMeta(meta);
  const correlationId = normalized.correlationId ?? getCorrelationId();
  return {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...normalized,
  };
}

function write(level: "info" | "warn" | "error"): LogFn {
  return (message, ...args) => {
    let text: string;
    let meta: Record<string, unknown> = {};

    if (typeof message === "string") {
      text = message;
    } else if (message instanceof Error) {
      text = message.message;
      meta = { error: message };
    } else if (message && typeof message === "object") {
      meta = message as Record<string, unknown>;
      text = typeof meta.message === "string" ? meta.message : "";
    } else {
      text = String(message);
    }

    for (const arg of args) {
      if (arg && typeof arg === "object") {
        meta = { ...meta, ...(arg as Record<string, unknown>) };
      }
    }

    const line = JSON.stringify(formatLogEntry(level, text, meta));
    if (level === "info") console.log(line);
    else if (level === "warn") console.warn(line);
    else console.error(line);
  };
}

export const logger = {
  info: write("info"),
  warn: write("warn"),
  error: write("error"),
};
