export type OperationOutcome = "known" | "unknown";

export interface FactoryErrorOptions {
  code: string;
  message: string;
  retryable?: boolean;
  outcome?: OperationOutcome;
  details?: Readonly<Record<string, unknown>>;
  cause?: unknown;
}

/** An expected failure with a stable, machine-readable code. */
export class FactoryError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly outcome: OperationOutcome;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(options: FactoryErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "FactoryError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.outcome = options.outcome ?? "known";
    this.details = options.details;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      outcome: this.outcome,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
