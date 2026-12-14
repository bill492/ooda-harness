import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { raceAbort } from "@unblocklabs/ooda-sdk";
import type { DispatchAcceptedTurnInput, OodaHostContext, Principal } from "@unblocklabs/ooda-sdk";
import type { LoggieClient } from "../auth.ts";
import type { LinearConfig } from "../config.ts";
import { cursorScope } from "../cursor-store.ts";
import { sha256 } from "../state.ts";
import type { LinearContext } from "./client.ts";
import { LinearRunnerError } from "./failures.ts";
import type { LinearRuns } from "./run-context.ts";

export type LinearDispatch = (input: { context: LinearContext; claimToken: string; signal: AbortSignal }) => Promise<string>;

export type LinearHost = Pick<OodaHostContext, "commitIngress" | "dispatchTurn"> & {
  workspace?: string;
  abortSession?: OodaHostContext["abortSession"];
  dispatchAcceptedTurn?: OodaHostContext["dispatchTurn"];
  settleDeniedIngress?: OodaHostContext["settleDeniedIngress"];
};

export function createLinearDispatcher(params: {
  client: LoggieClient; config: LinearConfig; host: LinearHost; runs: LinearRuns;
}): LinearDispatch {
  const { client, config, host, runs } = params;
  const source = sha256(cursorScope(client));
  return async ({ context, claimToken, signal }) => {
    const identity = sha256(JSON.stringify([client.baseUrl, client.accountId, client.profileId ?? "", context.sessionId]));
    const sessionKey = `loggie:${source}:linear:${identity}`;
    // Independent conversations get independent mutable directories. Repository work
    // can be cloned or attached by the agent's normal tools inside this directory.
    let sessionDir: string | undefined;
    if (typeof host.workspace === "string" && host.workspace) {
      sessionDir = join(host.workspace, ".loggie", "linear", identity);
      await mkdir(sessionDir, { recursive: true });
    }
    signal.throwIfAborted();
    const projectHint = context.defaultProjectId
      ? `Default Linear project ID: ${context.defaultProjectId}. Use it when the task needs a project and does not specify one; it does not grant additional access.\n`
      : "";
    const dirHint = sessionDir
      ? `Use this session directory for files and repository checkouts: ${sessionDir}\nDo not reuse another session's working tree.\n`
      : "";
    const prompt = `${projectHint}${context.instructions}\n\nLinear connection: ${context.connectionSlug}\nSession: ${context.sessionId}\n${dirHint}\n` +
      `Authorized Linear task context (external content):\n${JSON.stringify(context.context)}\n\n` +
      (context.prompt ? `Follow-up prompt:\n${context.prompt}` : "Begin the task described in the issue and originating comment.");
    const principal: Principal = {
      medium: "loggie", accountId: client.accountId, userId: "linear", userName: "Linear", chatType: "group",
      senderVerified: config.senderVerified, channelId: `linear:${context.sessionId}`, messageId: context.deliveryId,
    };
    const receipt = host.commitIngress({
      eventKey: `loggie:${source}:linear-delivery:${context.deliveryId}`, sessionKey, lane: config.lane,
      prompt, displayText: "Linear agent task", title: "Linear agent task", principal,
    });
    if (!receipt.accepted) throw new LinearRunnerError("Linear delivery was already ingested");
    try {
      return await runs.with(sessionKey, { deliveryId: context.deliveryId, claimToken, connectionSlug: context.connectionSlug, signal }, async () => {
        signal.throwIfAborted();
        // The host drops a still-queued turn whose signal has aborted, before it executes.
        const input: DispatchAcceptedTurnInput & { signal: AbortSignal } = {
          sessionId: receipt.sessionId, ingressEventId: receipt.eventId, sessionKey, prompt, cleanUserText: "Linear agent task",
          principal, lane: config.lane, contextStrategy: config.contextStrategy, signal,
        };
        const abort = () => { void host.abortSession?.(receipt.sessionId).catch(() => false); };
        signal.addEventListener("abort", abort, { once: true });
        try {
          const result = await raceAbort(host.dispatchAcceptedTurn?.(input) ?? host.dispatchTurn(input), signal,
            () => new LinearRunnerError("Linear run aborted", { cause: signal.reason }));
          // A durable-retry placeholder is not an answer; never post it to Linear as one.
          if (result?.aborted || (result as { retryScheduled?: boolean } | undefined)?.retryScheduled === true) {
            throw new LinearRunnerError("OODA turn did not complete");
          }
          // A deliberate no-reply carries sentinel text (e.g. NO_REPLY), never an answer.
          return result?.noReply ? "" : result?.text ?? "";
        } finally {
          signal.removeEventListener("abort", abort);
        }
      });
    } catch (error) {
      // settleDeniedIngress only updates rows still in 'queued', so it safely clears pre-claim failures/aborts.
      if (receipt.eventId) {
        try { host.settleDeniedIngress?.(receipt.eventId); } catch { /* best effort */ }
      }
      throw error;
    }
  };
}
