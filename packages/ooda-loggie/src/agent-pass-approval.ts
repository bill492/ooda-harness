import { startTimer, withTimeoutSignal } from "@unblocklabs/ooda-sdk";
import { LoggieRequestError } from "./auth.ts";
import { record } from "./state.ts";

const UUID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const STATUSES = ["pending", "approved", "rejected", "expired"];
const DECISIONS = ["PENDING_APPROVAL", "ALLOWED", "DENIED", "ERROR"];

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** A fixed, plugin-authored approval outcome; safe to log verbatim. */
export class LoggieApprovalError extends Error {}

// Network failures, request timeouts and retryable HTTP statuses; never auth, identity or schema failures.
function isTransientPollFailure(error: unknown): boolean {
  if (error instanceof LoggieRequestError || error instanceof TypeError) return true;
  const { retryable, status } = (error ?? {}) as { retryable?: unknown; status?: unknown };
  return retryable === true || (typeof status === "number" && (status === 408 || status === 429 || status >= 500));
}

/** The approval request ID of an Agent Pass `202 pending_approval` body, if it is one. */
export function pendingApprovalId(body: unknown): string | undefined {
  const value = record(body);
  return value?.status === "pending_approval" && isUuid(value.approvalRequestId) ? value.approvalRequestId : undefined;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { cancel(); reject(signal.reason); };
    const cancel = startTimer(ms, () => { signal.removeEventListener("abort", abort); resolve(); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

// Poll only the canonical same-server endpoint. Never repeat the original write.
export async function waitForAgentPassApproval(options: {
  body: unknown; poll: (path: string, signal: AbortSignal) => Promise<unknown>; signal?: AbortSignal;
  pollIntervalMs: number; timeoutMs: number;
}): Promise<{ status: number; body: unknown }> {
  const id = pendingApprovalId(options.body);
  if (!id) throw new LoggieApprovalError("Invalid Loggie approval response");
  return withTimeoutSignal(options.timeoutMs, options.signal, () => new LoggieApprovalError("Loggie approval timed out"), async signal => {
    for (;;) {
      signal.throwIfAborted();
      let raw: unknown;
      try { raw = await options.poll(`/api/agent-pass/approval-requests/${id}`, signal); }
      catch (error) {
        // A blip must not abandon a pending human decision; the deadline and signal still bound the wait.
        if (signal.aborted || !isTransientPollFailure(error)) throw error;
        await sleep(options.pollIntervalMs, signal);
        continue;
      }
      const result = record(raw);
      const statusCode = result?.statusCode;
      if (!result || !isUuid(result.id) || !STATUSES.includes(result.approvalStatus as string) ||
          !DECISIONS.includes(result.decision as string) || !(statusCode === null || Number.isInteger(statusCode))) {
        throw new LoggieApprovalError("Invalid Loggie approval response");
      }
      if (result.id !== id) throw new LoggieApprovalError("Loggie approval identity mismatch");
      if (result.approvalStatus === "rejected" || result.approvalStatus === "expired") throw new LoggieApprovalError(`Loggie approval ${result.approvalStatus}`);
      if (result.approvalStatus === "pending" && (result.decision === "DENIED" || result.decision === "ERROR")) {
        throw new LoggieApprovalError(`Loggie approval ${result.decision === "DENIED" ? "denied" : "failed"}`);
      }
      // Approval is recorded before replay completes. Keep waiting until the
      // replay has a final decision, even after the human approves it.
      if (result.approvalStatus === "approved" && result.decision !== "PENDING_APPROVAL") {
        if (result.decision !== "ALLOWED" || typeof statusCode !== "number" || statusCode < 200 || statusCode >= 300) {
          throw new LoggieApprovalError("Approved Loggie request failed");
        }
        return { status: statusCode, body: result.responseBody };
      }
      await sleep(options.pollIntervalMs, signal);
    }
  });
}
