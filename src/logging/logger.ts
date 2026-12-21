import { pino, type DestinationStream, type Logger as PinoLogger } from "pino";
import { redactSecrets } from "./redaction.js";

export interface Logger {
  debug(fields: Record<string, unknown>, message?: string): void;
  info(fields: Record<string, unknown>, message?: string): void;
  warn(fields: Record<string, unknown>, message?: string): void;
  error(fields: Record<string, unknown>, message?: string): void;
}

export interface CreateLoggerOptions {
  level?: "debug" | "info" | "warn" | "error";
  service?: string;
  stream?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const destination = options.stream ?? pino.destination(1);
  const logger = pino(
    {
      level: options.level ?? "info",
      base: { service: options.service ?? "software-factory" },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination,
  );

  function write(level: "debug" | "info" | "warn" | "error") {
    return (fields: Record<string, unknown>, message?: string): void => {
      const safeFields = redactSecrets(fields) as Record<string, unknown>;
      const log: PinoLogger = logger;
      if (message === undefined) {
        log[level](safeFields);
      } else {
        log[level](safeFields, redactSecrets(message) as string);
      }
    };
  }

  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  };
}
