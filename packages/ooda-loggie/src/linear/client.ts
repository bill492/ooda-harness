import { MAX_TIMER_MS } from "@unblocklabs/ooda-sdk";
import { waitForAgentPassApproval, isUuid } from "../agent-pass-approval.ts";
import { cancelBody, readResponseText, type LoggieClient } from "../auth.ts";
import type { LinearConfig } from "../config.ts";
import { record } from "../state.ts";
import { expectShape, LinearApiError, LinearRunnerError } from "./failures.ts";

export type LinearClient = (path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;

export interface LinearContext {
  deliveryId: string;
  sessionId: string;
  connectionSlug: string;
  defaultProjectId?: string | null;
  communicationEnabled: boolean;
  instructions: string;
  prompt: string | null;
  context: unknown;
}

export function parseLinearContext(value: unknown): LinearContext {
  const v = record(value);
  expectShape(v && isUuid(v.deliveryId) && typeof v.sessionId === "string" && v.sessionId &&
    typeof v.connectionSlug === "string" && (v.defaultProjectId == null || isUuid(v.defaultProjectId)) &&
    typeof v.communicationEnabled === "boolean" && typeof v.instructions === "string" &&
    (v.prompt === null || typeof v.prompt === "string") && "context" in v);
  return v as unknown as LinearContext;
}

function retryAfterMs(header: string | null): number | undefined {
  if (header === null) return;
  const seconds = Number(header);
  const ms = header.trim() && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  // An explicit "0" or past date means retry now; callers choose the default when absent.
  return Number.isFinite(ms) ? Math.min(MAX_TIMER_MS, Math.max(0, ms)) : undefined;
}

export function createLinearClient(client: LoggieClient, config: LinearConfig): LinearClient {
  const request = async (path: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; body: unknown }> => {
    const response = await client.request(path, {
      method: body === undefined ? "GET" : "POST", signal, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, config.requestTimeoutMs);
    if (!response.ok) {
      await cancelBody(response);
      throw new LinearApiError(response.status, retryAfterMs(response.headers.get("retry-after")));
    }
    return { status: response.status, body: JSON.parse(await readResponseText(response, config.maxContextBytes)) as unknown };
  };
  return async (path, body, signal) => {
    const result = await request(`/api/linear-agent/deliveries/${path}`, body, signal);
    if (result.status !== 202 || !path.endsWith("/activities")) return result.body;
    const activityId = record(result.body)?.id;
    expectShape(isUuid(activityId));
    const approved = await waitForAgentPassApproval({
      body: result.body, signal, pollIntervalMs: config.approvalPollIntervalMs, timeoutMs: config.approvalTimeoutMs,
      poll: async (pollPath, pollSignal) => (await request(pollPath, undefined, pollSignal)).body,
    });
    const errors = (value: unknown) => {
      const list = record(value)?.errors;
      expectShape(list === undefined || Array.isArray(list));
      return list?.length ?? 0;
    };
    if (approved.body == null) {
      // Body logging is optional. Prove the immutable activity exists through a
      // separately authorized read instead of treating an HTTP 200 as delivery.
      const claimToken = record(body)?.claimToken;
      expectShape(isUuid(claimToken));
      const verification = await request(`/api/linear-agent/deliveries/${path.split("/")[0]}/call`, {
        claimToken, query: "query LoggieApprovedActivity($id: String!) { agentActivity(id: $id) { id } }", variables: { id: activityId },
      }, signal);
      if (verification.status !== 200) throw new LinearRunnerError("Approved Linear activity could not be verified");
      expectShape(record(record(record(verification.body)?.data)?.agentActivity)?.id === activityId);
      if (errors(verification.body)) throw new LinearRunnerError("Approved Linear activity verification failed");
      return { id: activityId, status: "SENT" };
    }
    const created = record(record(record(approved.body)?.data)?.agentActivityCreate);
    expectShape(created?.success === true && record(created.agentActivity)?.id === activityId);
    if (errors(approved.body)) throw new LinearRunnerError("Approved Linear activity failed");
    return { id: activityId, status: "SENT" };
  };
}
