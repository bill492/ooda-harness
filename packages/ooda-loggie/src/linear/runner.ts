import { randomUUID } from "node:crypto";
import { MAX_TIMER_MS, type OodaLogger } from "@unblocklabs/ooda-sdk";
import { isUuid, sleep } from "../agent-pass-approval.ts";
import type { LinearConfig } from "../config.ts";
import type { LoggieEvent } from "../socket.ts";
import { record } from "../state.ts";
import { parseLinearContext, type LinearClient } from "./client.ts";
import type { LinearDispatch } from "./dispatch.ts";
import { describeLinearFailure, expectShape, isTransientLinearFailure, LinearApiError, LinearRunnerError } from "./failures.ts";
import { createLinearLease, type LinearLease } from "./lease.ts";

export const LINEAR_EVENTS = ["linear.agent.delivery", "linear.agent.control"];

interface Delivery { id: string; status: string; sessionId: string }
interface Run { sessionId: string; controller: AbortController; task: Promise<void>; checkClaim: () => void }

function parsePending(value: unknown): { nextCursor: string | null; deliveries: Delivery[] } {
  const page = record(value);
  const next = page?.nextCursor;
  expectShape(page && Array.isArray(page.deliveries) && (next == null || (typeof next === "string" && /^\d+$/.test(next))));
  return {
    nextCursor: (next as string | null | undefined) ?? null,
    deliveries: page.deliveries.map((item: unknown) => {
      const delivery = record(item);
      const sessionId = record(delivery?.session)?.linearSessionId;
      expectShape(delivery && isUuid(delivery.id) && typeof delivery.status === "string" && typeof sessionId === "string");
      return { id: delivery.id, status: delivery.status, sessionId };
    }),
  };
}

function activityStatus(value: unknown): string {
  const activity = record(value);
  expectShape(activity && typeof activity.id === "string" && typeof activity.status === "string");
  return activity.status;
}

export type LinearRunner = ReturnType<typeof createLinearRunner>;

export function createLinearRunner(options: {
  client: LinearClient; dispatch: LinearDispatch; config: LinearConfig; profileId?: string; logger: OodaLogger;
  canAccept?: () => boolean;
}) {
  const { client, config } = options;
  const warn = (message: string) => options.logger.warn(message);
  const info = (message: string) => options.logger.info(message);
  // Claims and execution-start markers live on the server, independently of the
  // event cursor. A new process never adopts an already-started run.
  const executorId = randomUUID();
  const lifetime = new AbortController();
  const running = new Map<string, Run>();
  const full = () => config.concurrency > 0 && running.size >= config.concurrency;
  let polling = false;
  let pollRequested = false;
  let retryBlockedClaims = false;
  let stopped = false;
  let cursor: string | null = null;
  let pendingDeliveries: Delivery[] = [];
  let retryAt = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  const schedulePoll = (at: number) => {
    if (stopped) return;
    clearTimeout(retryTimer);
    // drain() re-checks retryAt, so a clamped timer that fires early just re-arms.
    retryTimer = setTimeout(() => { retryTimer = undefined; void drain(); }, Math.min(MAX_TIMER_MS, Math.max(1, at - Date.now())));
    retryTimer.unref?.();
  };
  // Limit only queue reads and claim attempts (including 409s), across all
  // wakeups. Heartbeats bypass this local budget but share the server quota.
  const discoveryRequests: number[] = [];
  const takeDiscoverySlot = () => {
    if (config.discoveryRequestLimit === 0 || config.discoveryWindowMs === 0) return true;
    const now = Date.now();
    while (discoveryRequests.length && discoveryRequests[0] <= now - config.discoveryWindowMs) discoveryRequests.shift();
    if (discoveryRequests.length >= config.discoveryRequestLimit) {
      schedulePoll(discoveryRequests[0] + config.discoveryWindowMs);
      return false;
    }
    discoveryRequests.push(now);
    return true;
  };
  const startRun = (delivery: Delivery, onClaimed: (error?: unknown) => void): Run => {
    const id = delivery.id;
    const controller = new AbortController();
    let claimToken: string | null = null;
    let started = false;
    let lease: LinearLease | undefined;
    let recheckRequested = false;
    let finishing = false;
    // One bounded retry of an idempotent request (same body, same activity key) after a transient failure.
    const retryOnce = async (path: string, body: unknown): Promise<unknown> => {
      try { return await client(path, body, controller.signal); }
      catch (error) {
        if (controller.signal.aborted || !isTransientLinearFailure(error)) throw error;
        await sleep(config.retryMs, controller.signal);
        return client(path, body, controller.signal);
      }
    };
    const task = (async () => {
      try {
        const claimedAt = Date.now();
        const claim = record(await client(`${id}/claim`, { executorId }, controller.signal));
        expectShape(claim && typeof claim.status === "string" && (claim.claimToken === null || isUuid(claim.claimToken)));
        claimToken = claim.claimToken as string | null;
        if (!claimToken || claim.status !== "CLAIMED") return;
        onClaimed();
        lease = createLinearLease({ client, config, deliveryId: id, claimToken, claimedAt, controller, warn, info });
        // A stop can arrive before the claim response supplies its token.
        if (recheckRequested) await lease.check();
        controller.signal.throwIfAborted();
        const context = parseLinearContext(await retryOnce(`${id}/context`, { claimToken }));
        if (context.deliveryId !== id) throw new LinearRunnerError("Linear delivery identity mismatch");
        if (context.sessionId !== delivery.sessionId) throw new LinearRunnerError("Linear session identity mismatch");
        controller.signal.throwIfAborted();
        if (context.communicationEnabled) {
          const progress = activityStatus(await retryOnce(`${id}/activities`, {
            claimToken, key: randomUUID(), content: { type: "thought", body: "Your agent is starting work." },
          }));
          if (progress !== "SENT") throw new LinearRunnerError("Linear communication is unavailable");
        }
        // Set this before the request: a lost start response has an unknown outcome.
        started = true;
        await client(`${id}/start`, { claimToken }, controller.signal);
        controller.signal.throwIfAborted();
        const response = (await options.dispatch({ context, claimToken, signal: controller.signal })).trim();
        controller.signal.throwIfAborted();
        if (context.communicationEnabled) {
          const body = (config.maxResponseChars > 0 ? response.slice(0, config.maxResponseChars) : response) ||
            "Agent run completed without a text response.";
          const result = activityStatus(await retryOnce(`${id}/activities`, {
            claimToken, key: randomUUID(), content: { type: "response", body },
          }));
          if (result !== "SENT") throw new LinearRunnerError("Linear response requires reconciliation");
        }
        finishing = true;
        await retryOnce(`${id}/finish`, { claimToken, status: "COMPLETED" });
      } catch (error) {
        if (finishing) {
          // The server may already have recorded COMPLETED; a second finish would contradict it.
          warn(`Linear delivery ${id} could not confirm COMPLETED: ${describeLinearFailure(controller.signal.aborted ? controller.signal.reason : error)}. Server state is unconfirmed; inspect it with loggie linear inspect.`);
          return;
        }
        const unclaimedConflict = !claimToken && error instanceof LinearApiError && error.status === 409;
        if (!claimToken && (isTransientLinearFailure(error) || (error instanceof LinearApiError && [401, 403].includes(error.status)))) {
          onClaimed(error);
          return;
        }
        if (unclaimedConflict) retryBlockedClaims = true;
        const cause = controller.signal.aborted ? controller.signal.reason : error;
        // Only an unacquired claim conflict is expected; later 409s lose work.
        if (!unclaimedConflict) warn(`Linear delivery ${id} ${started ? "requires reconciliation" : "could not start"}: ${describeLinearFailure(cause)}. Inspect it with loggie linear inspect.`);
        if (claimToken) {
          if (!started && !controller.signal.aborted) {
            await client(`${id}/activities`, {
              claimToken, key: randomUUID(), content: { type: "error", body: "The agent could not start. Inspect the Loggie delivery and gateway logs for the cause." },
            }, controller.signal).then(result => {
              if (activityStatus(result) !== "SENT") throw new LinearRunnerError("Linear error activity delivery was not confirmed");
            }).catch(reportError => warn(`Linear delivery ${id} error activity could not be sent: ${describeLinearFailure(reportError)}.`));
          }
          // After execution begins, errors cannot establish that no tools ran.
          const status = started ? "RECONCILIATION_REQUIRED" : "FAILED";
          // Bounded even when aborted or requestTimeoutMs is 0, so stop() and reload cannot hang on it.
          const finishSignal = AbortSignal.timeout(config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 15_000);
          await client(`${id}/finish`, { claimToken, status }, finishSignal).catch(finishError => {
            warn(`Linear delivery ${id} could not record ${status}: ${describeLinearFailure(finishError)}. Server state is unconfirmed; inspect it with loggie linear inspect.`);
          });
        }
      } finally { lease?.stop(); }
    })();
    return {
      sessionId: delivery.sessionId, controller, task,
      checkClaim: () => {
        if (lease) void lease.check();
        else recheckRequested = true;
      },
    };
  };
  const drain = async (): Promise<void> => {
    if (polling || stopped || full()) return;
    if (options.canAccept && !options.canAccept()) {
      retryAt = Date.now() + config.discoveryRetryMs;
      schedulePoll(retryAt);
      return;
    }
    if (Date.now() < retryAt) { schedulePoll(retryAt); return; }
    polling = true;
    clearTimeout(retryTimer);
    // A wakeup during a retained page needs a fresh sweep after that page. A
    // wakeup during a request must also survive an older, possibly empty result.
    if (!pendingDeliveries.length && !cursor) pollRequested = false;
    try {
      do {
        if (!pendingDeliveries.length) {
          if (!takeDiscoverySlot()) return;
          const pending = parsePending(await client(cursor ? `pending?cursor=${cursor}` : "pending", undefined, lifetime.signal));
          if (pending.nextCursor && cursor && BigInt(pending.nextCursor) <= BigInt(cursor)) throw new LinearRunnerError("Linear delivery cursor did not advance");
          pendingDeliveries = pending.deliveries;
          cursor = pending.nextCursor;
        }
        while (pendingDeliveries.length && !full() && !stopped) {
          if (options.canAccept && !options.canAccept()) {
            retryAt = Date.now() + config.discoveryRetryMs;
            schedulePoll(retryAt);
            return;
          }
          const delivery = pendingDeliveries[0];
          if (!["PENDING", "CLAIMED"].includes(delivery.status) || running.has(delivery.id) ||
              [...running.values()].some(run => run.sessionId === delivery.sessionId)) {
            pendingDeliveries.shift();
            continue;
          }
          if (!takeDiscoverySlot()) return;
          let onClaimed!: (error?: unknown) => void;
          let claimAcquired = false;
          // Wait only for acquisition/failure, not execution, so rejected claims
          // release their slot and successful runs can execute concurrently.
          const claimSettled = new Promise<unknown>(resolve => { onClaimed = resolve; });
          const run = startRun(delivery, error => { claimAcquired = error === undefined; onClaimed(error); });
          run.task = run.task.finally(() => {
            running.delete(delivery.id);
            onClaimed();
            // Rejected claims use a delayed retry; only an acquired run frees
            // execution capacity and can unblock the next conversation turn.
            if (claimAcquired) void poll();
          });
          running.set(delivery.id, run);
          // Keep this item and the page cursor when throttled, so the next poll
          // resumes here rather than spending its budget on earlier blocked work.
          const error = await claimSettled;
          if (error) {
            running.delete(delivery.id);
            const status = error instanceof LinearApiError ? error.status : undefined;
            // A per-delivery 403 is not credential-wide: skip it without touching other runs.
            if (status === 403) {
              pendingDeliveries.shift();
              warn(`Linear delivery ${delivery.id} claim was forbidden (HTTP_403); skipping it.`);
              continue;
            }
            // Keep a rate-limited (429) or unauthorized (401) item; skip a transiently failed one so it
            // cannot wedge healthy siblings, and sweep for it again once this page drains.
            if (status !== 429 && status !== 401) {
              pendingDeliveries.shift();
              retryBlockedClaims = true;
            }
            throw error;
          }
          pendingDeliveries.shift();
        }
      } while (cursor && !stopped && !full());
      if (!pendingDeliveries.length && !cursor && retryBlockedClaims) {
        retryBlockedClaims = false;
        schedulePoll(Date.now() + config.blockedClaimRetryMs);
      }
    } catch (error) {
      if (stopped) return;
      const diagnostic = describeLinearFailure(error);
      if (error instanceof LinearApiError && error.status === 429) {
        const wait = error.retryAfterMs ?? 60_000;
        retryAt = Date.now() + wait;
        schedulePoll(retryAt);
        warn(`Linear discovery rate limited (${diagnostic}); retrying in ${wait}ms.`);
      } else if (error instanceof LinearApiError && [401, 403].includes(error.status)) {
        if (config.pollIntervalMs > 0) {
          retryAt = Date.now() + config.pollIntervalMs;
          schedulePoll(retryAt);
        }
        for (const run of running.values()) run.controller.abort(error);
        warn(`Linear discovery authorization failed (${diagnostic}); active runs aborted. Check the Loggie credential and binding permissions before the next poll.`);
      } else if (isTransientLinearFailure(error)) {
        retryAt = Date.now() + config.discoveryRetryMs;
        schedulePoll(retryAt);
        warn(`Unable to recover pending Linear deliveries: ${diagnostic}; retrying in ${config.discoveryRetryMs}ms.`);
      } else {
        cursor = null;
        pendingDeliveries = [];
        warn(`Unable to recover pending Linear deliveries: ${diagnostic}. Check backend compatibility and delivery state; retrying on the next poll.`);
      }
    } finally {
      polling = false;
      if (pollRequested && !pendingDeliveries.length && !cursor && !full() && Date.now() >= retryAt) schedulePoll(Date.now());
    }
  };
  const poll = () => { pollRequested = true; return drain(); };
  const interval = config.pollIntervalMs > 0 ? setInterval(() => void poll(), config.pollIntervalMs) : undefined;
  interval?.unref();
  void poll();
  return {
    handleEvent(event: LoggieEvent) {
      const { payload } = event;
      if (!LINEAR_EVENTS.includes(event.type) || !isUuid(payload.deliveryId) || typeof payload.sessionId !== "string") return;
      const profile = event.profileId ?? payload.agentProfileId;
      if (options.profileId && profile !== undefined && profile !== options.profileId) return;
      if (payload.control === "stop") {
        // Socket replay can contain a stop older than this resumed turn. The
        // server checks this delivery's current claim before we cancel it.
        for (const run of running.values()) if (run.sessionId === payload.sessionId) run.checkClaim();
      } else void poll();
    },
    poll,
    async stop() {
      stopped = true;
      clearInterval(interval);
      clearTimeout(retryTimer);
      const reason = new LinearRunnerError("Linear runner stopped");
      lifetime.abort(reason);
      for (const run of running.values()) run.controller.abort(reason);
      await Promise.allSettled([...running.values()].map(run => run.task));
    },
  };
}
