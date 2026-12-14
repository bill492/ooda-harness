import { LoggieApprovalError } from "../agent-pass-approval.ts";
import { LoggieRequestError, LoggieResponseSizeError } from "../auth.ts";

export class LinearApiError extends Error {
  readonly status: number;
  /** An explicit Retry-After delay (0 allowed); undefined when the server sent none. */
  readonly retryAfterMs: number | undefined;
  constructor(status: number, retryAfterMs?: number) {
    super(`Loggie Linear request failed (${status})`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// Only plugin-authored messages use this type; never wrap provider prose in it.
export class LinearRunnerError extends Error {}

export class LinearSchemaError extends Error {
  constructor() { super("Invalid Linear backend response schema"); }
}

export function expectShape(condition: unknown): asserts condition {
  if (!condition) throw new LinearSchemaError();
}

const isTimeout = (error: unknown) => error instanceof Error && error.name === "TimeoutError";

/** Fixed diagnostics only: provider bodies, URLs and credentials never reach logs. */
export function describeLinearFailure(error: unknown): string {
  if (error instanceof LinearApiError) return `HTTP_${error.status}`;
  if (error instanceof LinearSchemaError || error instanceof LoggieResponseSizeError || error instanceof LoggieApprovalError) return error.message;
  if (isTimeout(error)) return "Linear request timed out";
  if (error instanceof SyntaxError) return "Invalid Linear backend JSON";
  if (error instanceof LinearRunnerError) return `${error.message}${error.cause === undefined ? "" : `; ${describeLinearFailure(error.cause)}`}`;
  if (error instanceof LoggieRequestError) return "Linear request failed";
  if (error instanceof Error && error.name === "AbortError") return "Linear run aborted";
  return "Linear run failed";
}

export function isTransientLinearFailure(error: unknown): boolean {
  if (error instanceof LinearApiError) return error.status === 408 || error.status === 429 || error.status >= 500;
  return error instanceof LoggieRequestError || error instanceof TypeError || isTimeout(error);
}
