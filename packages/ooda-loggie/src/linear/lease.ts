import { MAX_TIMER_MS } from "@unblocklabs/ooda-sdk";
import type { LinearConfig } from "../config.ts";
import { record } from "../state.ts";
import type { LinearClient } from "./client.ts";
import { describeLinearFailure, expectShape, isTransientLinearFailure, LinearApiError, LinearRunnerError } from "./failures.ts";

export type LinearLease = ReturnType<typeof createLinearLease>;

// Heartbeat returns { ok: true } only after renewing an active claim and rejects stopped claims with 409.
export function createLinearLease(options: {
  client: LinearClient; config: Pick<LinearConfig, "leaseMs" | "heartbeatMs" | "retryMs">;
  deliveryId: string; claimToken: string; claimedAt: number; controller: AbortController;
  warn?: (message: string) => void; info?: (message: string) => void;
}) {
  const { controller, deliveryId, claimToken, config } = options;
  let expiresAt = options.claimedAt + config.leaseMs;
  let lastFailure: unknown;
  let renewalTimer: NodeJS.Timeout | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  let renewing: Promise<void> | undefined;
  let recheckRequested = false;
  let retryAt = 0;
  let stopped = false;
  const timer = (at: number, fn: () => void) => {
    const handle = setTimeout(fn, Math.min(MAX_TIMER_MS, Math.max(1, at - Date.now())));
    handle.unref?.();
    return handle;
  };
  const stop = () => {
    stopped = true;
    clearTimeout(renewalTimer);
    clearTimeout(expiryTimer);
    controller.signal.removeEventListener("abort", stop);
  };
  const expire = () => {
    if (stopped || controller.signal.aborted) return;
    const error = new LinearRunnerError("Linear lease renewal deadline expired", { cause: lastFailure });
    options.warn?.(`Linear delivery ${deliveryId} aborted: ${describeLinearFailure(error)}. Inspect the delivery before retrying work.`);
    controller.abort(error);
  };
  const armExpiry = () => {
    clearTimeout(expiryTimer);
    if (Date.now() >= expiresAt) { expire(); return; }
    // A clamped timer that fires early re-arms for the remainder.
    expiryTimer = timer(expiresAt, armExpiry);
  };
  const schedule = (at: number) => {
    clearTimeout(renewalTimer);
    renewalTimer = timer(at, () => void renew());
  };
  const renew = (checkAfterStop = false): Promise<void> | undefined => {
    recheckRequested ||= checkAfterStop;
    if (stopped || controller.signal.aborted) return;
    if (renewing) return renewing;
    if (Date.now() >= expiresAt) { expire(); return; }
    if (Date.now() < retryAt) { schedule(retryAt); return; }
    clearTimeout(renewalTimer);
    const checkingStop = recheckRequested;
    recheckRequested = false;
    const requestStartedAt = Date.now();
    renewing = Promise.resolve().then(async () => {
      try {
        expectShape(record(await options.client(`${deliveryId}/heartbeat`, { claimToken }, controller.signal))?.ok === true);
        if (stopped || controller.signal.aborted) return;
        if (Date.now() >= expiresAt) { expire(); return; }
        // Use request start, not response arrival: a delayed response must not
        // extend our local authority beyond the server's confirmed lease.
        expiresAt = requestStartedAt + config.leaseMs;
        lastFailure = undefined;
        retryAt = 0;
        armExpiry();
        if (checkingStop) options.info?.(`Linear delivery ${deliveryId} ignored a replayed stop: its current claim is still active.`);
        schedule(Date.now() + config.heartbeatMs);
      } catch (error) {
        if (stopped || controller.signal.aborted) return;
        lastFailure = error;
        if (!isTransientLinearFailure(error)) {
          options.warn?.(`Linear delivery ${deliveryId} heartbeat rejected: ${describeLinearFailure(error)}. Aborting execution.`);
          controller.abort(error);
          return;
        }
        recheckRequested ||= checkingStop;
        let delay = error instanceof LinearApiError && error.status === 429 ? error.retryAfterMs ?? config.retryMs : config.retryMs;
        // A retry scheduled past expiry guarantees lease loss; try again while the lease is still live.
        const remaining = expiresAt - Date.now();
        if (remaining <= 1) { expire(); return; }
        if (delay >= remaining) delay = Math.max(1, Math.min(delay, Math.floor(remaining / 2)));
        retryAt = Date.now() + delay;
        options.warn?.(`Linear delivery ${deliveryId} heartbeat failed: ${describeLinearFailure(error)}; retry in ${delay}ms if its confirmed lease remains live.`);
        schedule(retryAt);
      } finally {
        renewing = undefined;
        // A stop received during a request needs a check begun after that request.
        if (recheckRequested && Date.now() >= retryAt) void renew();
      }
    });
    return renewing;
  };
  controller.signal.addEventListener("abort", stop, { once: true });
  armExpiry();
  if (!stopped) schedule(Date.now() + config.heartbeatMs);
  return { check: () => renew(true), stop };
}
