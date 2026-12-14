import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import type { DispatchAcceptedTurnInput, IngestMessageInput, OodaHostContext, OodaService, OodaTool, ToolCallContext } from "@unblocklabs/ooda-sdk";
import { resolveAuth } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import plugin from "../src/index.ts";
import { createLinearClient } from "../src/linear/client.ts";
import { createLinearDispatcher } from "../src/linear/dispatch.ts";
import { LinearApiError } from "../src/linear/failures.ts";
import { LinearRuns } from "../src/linear/run-context.ts";
import { createLinearRunner } from "../src/linear/runner.ts";
import type { LoggieEvent } from "../src/socket.ts";
import { createLoggieTools } from "../src/tools.ts";

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;
interface Delivery { id: string; session: string; status: string; communicationEnabled: boolean; token: string; stopped?: boolean }

async function eventually<T>(check: () => T): Promise<NonNullable<T>> {
  for (let i = 0; i < 400; i++) {
    const value = check();
    if (value) return value;
    await delay(5);
  }
  assert.fail("Expected condition was not observed");
}

/** A stateful Loggie Linear backend. `override` can answer any path first. */
async function backend(t: TestContext, override: (path: string, body: Record<string, unknown> | undefined) => Reply = () => undefined) {
  const deliveries = new Map<string, Delivery>();
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = (req.url ?? "").replace("/api/linear-agent/deliveries/", "");
    calls.push({ path, body });
    const [id, action] = path.split("/");
    const delivery = deliveries.get(id);
    const reply = override(path, body) ?? (
      path === "pending" ? { body: { nextCursor: null, deliveries: [...deliveries.values()].filter(d => d.status === "PENDING").map(d => ({ id: d.id, status: d.status, session: { linearSessionId: d.session } })) } }
      : !delivery ? { status: 404 }
      : action === "claim" ? (delivery.status === "PENDING" ? (delivery.status = "CLAIMED", { body: { status: "CLAIMED", claimToken: delivery.token } }) : { status: 409 })
      : body?.claimToken !== delivery.token ? { status: 403 }
      : action === "context" ? { body: { deliveryId: id, sessionId: delivery.session, connectionSlug: "linear", defaultProjectId: null, communicationEnabled: delivery.communicationEnabled, instructions: "Handle the issue.", prompt: null, context: { issue: "ENG-1" } } }
      : action === "heartbeat" ? (delivery.stopped ? { status: 409 } : { body: { ok: true } })
      : action === "activities" ? { body: { id: randomUUID(), status: "SENT" } }
      : action === "start" ? (delivery.status = "STARTED", { body: { ok: true } })
      : action === "finish" ? (delivery.status = String(body?.status), { body: { ok: true } })
      : action === "call" ? { body: { data: { ok: true } } }
      : { status: 404 });
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers }).end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  });
  const wss = new WebSocketServer({ server: http, path: "/api/events/socket" });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert(address && typeof address !== "string");
  const home = await mkdtemp(join(tmpdir(), "ooda-loggie-linear-"));
  const cleanup: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const fn of cleanup) await fn();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const add = (session = `session-${deliveries.size + 1}`, communicationEnabled = true) => {
    const delivery: Delivery = { id: randomUUID(), session, status: "PENDING", communicationEnabled, token: randomUUID() };
    deliveries.set(delivery.id, delivery);
    return delivery;
  };
  const configFor = (linear: Record<string, unknown> = {}) => parseConfig({
    token: "linear-key", baseUrl, profileId: "profile", meetings: { enabled: false },
    linear: { enabled: true, pollIntervalMs: 0, discoveryRequestLimit: 0, approvalPollIntervalMs: 1, ...linear },
  }, home);
  return {
    baseUrl, home, calls, deliveries, add, wss, cleanup, configFor,
    async start(dispatch: (input: DispatchAcceptedTurnInput) => Promise<unknown>, linear: Record<string, unknown> = {}) {
      const config = configFor(linear);
      const client = await resolveAuth(config, { home, env: {} });
      const commits: IngestMessageInput[] = [];
      const aborted: string[] = [];
      const logs: string[] = [];
      const runs = new LinearRuns();
      const host = {
        workspace: join(home, "workspace"),
        commitIngress(input: IngestMessageInput) {
          commits.push(input);
          return { accepted: true, sessionId: `ooda-${commits.length}`, conversationId: "c", eventId: `e-${commits.length}` };
        },
        dispatchTurn: dispatch,
        async abortSession(id: string) { aborted.push(id); return true; },
      } as unknown as OodaHostContext;
      const runner = createLinearRunner({
        client: createLinearClient(client, config.linear), config: config.linear, profileId: client.profileId,
        logger: { debug() {}, error() {}, info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
        dispatch: createLinearDispatcher({ client, config: config.linear, host, runs }),
      });
      cleanup.push(() => runner.stop());
      const tools = createLoggieTools(() => ({ toolsEnabled: true, client, config, linearRuns: runs, signal: new AbortController().signal }));
      return { runner, commits, aborted, logs, runs, client, config, tools };
    },
  };
}

const actions = (calls: Array<{ path: string; body?: Record<string, unknown> }>, id: string) =>
  calls.filter(({ path }) => path.startsWith(id)).map(({ path, body }) => {
    const action = path.split("/")[1];
    const content = body?.content as { type?: string } | undefined;
    return action === "activities" ? `activities:${content?.type}` : action === "finish" ? `finish:${String(body?.status)}` : action;
  });
const stopEvent = (sessionId: string, cursor = "9"): LoggieEvent => ({
  type: "linear.agent.control", eventId: cursor, cursor, profileId: "profile",
  payload: { agentProfileId: "profile", deliveryId: randomUUID(), sessionId, control: "stop" },
});

test("a pending delivery runs claim → context → thought → start → turn → response → COMPLETED, with the claim scoped to its tools", async t => {
  const fixture = await backend(t);
  const delivery = fixture.add("linear-session-1");
  const seenInTurn: string[] = [];
  const { commits, tools, runs } = await fixture.start(async input => {
    assert.ok(runs.get(input.sessionKey));
    const call = tools[1];
    const result = await call.execute({ connection: "linear", path: "/", method: "POST", body: { query: "{ viewer { id } }" } }, { sessionKey: input.sessionKey } as ToolCallContext);
    seenInTurn.push((result.content[0] as { text: string }).text);
    return { text: `  ${"r".repeat(40_000)}  `, runId: "r", sessionId: input.sessionId, runner: "fake", model: "m", durationMs: 0 };
  });
  await eventually(() => delivery.status === "COMPLETED");
  assert.deepEqual(actions(fixture.calls, delivery.id), ["claim", "context", "activities:thought", "start", "call", "activities:response", "finish:COMPLETED"]);
  assert.deepEqual(seenInTurn, ['HTTP 200\n{"data":{"ok":true}}']);
  assert.deepEqual(fixture.calls.find(({ path }) => path === `${delivery.id}/call`)?.body, { query: "{ viewer { id } }", claimToken: delivery.token });
  const response = fixture.calls.find(({ path, body }) => path.endsWith("/activities") && (body?.content as { type: string }).type === "response");
  assert.equal((response?.body?.content as { body: string }).body, "r".repeat(32_000));
  const [commit] = commits;
  assert.match(commit.sessionKey, /^loggie:[0-9a-f]{64}:linear:[0-9a-f]{64}$/);
  assert.equal(commit.eventKey, `${commit.sessionKey.split(":linear:")[0]}:linear-delivery:${delivery.id}`);
  assert.equal(commit.lane, "subagent");
  assert.deepEqual({ ...commit.principal }, {
    medium: "loggie", accountId: "default", userId: "linear", userName: "Linear", chatType: "group",
    senderVerified: false, channelId: "linear:linear-session-1", messageId: delivery.id,
  });
  const dir = join(fixture.home, "workspace", ".loggie", "linear", commit.sessionKey.split(":linear:")[1]);
  assert.ok((await stat(dir)).isDirectory());
  assert.ok(commit.prompt.startsWith("Handle the issue.\n\nLinear connection: linear\nSession: linear-session-1\n"));
  assert.ok(commit.prompt.includes(dir) && commit.prompt.includes('{"issue":"ENG-1"}') && commit.prompt.endsWith("Begin the task described in the issue and originating comment."));
  assert.equal(runs.get(commit.sessionKey), undefined);
});

test("silent, aborted and durable-retry turns: no Linear chatter when disabled, never a placeholder answer", async t => {
  const fixture = await backend(t);
  const quiet = fixture.add("quiet", false);
  const retry = fixture.add("retry");
  const aborted = fixture.add("aborted");
  const { logs } = await fixture.start(async input => {
    const channel = input.principal.channelId;
    return {
      text: channel === "linear:retry" ? "Your request will be retried." : "done", runId: "r", sessionId: input.sessionId, runner: "f", model: "m", durationMs: 0,
      ...(channel === "linear:retry" ? { retryScheduled: true } : channel === "linear:aborted" ? { aborted: true } : {}),
    };
  }, { concurrency: 0, retryMs: 10 });
  await eventually(() => [quiet, retry, aborted].every(d => d.status !== "PENDING" && d.status !== "CLAIMED" && d.status !== "STARTED"));
  assert.deepEqual(actions(fixture.calls, quiet.id), ["claim", "context", "start", "finish:COMPLETED"]);
  for (const d of [retry, aborted]) assert.deepEqual(actions(fixture.calls, d.id), ["claim", "context", "activities:thought", "start", "finish:RECONCILIATION_REQUIRED"]);
  assert.ok(logs.some(m => m.includes(`${retry.id} requires reconciliation: OODA turn did not complete`)));
});

test("an HTTP 202 activity waits for approval and verifies a body-less replay with a GraphQL readback", async t => {
  const deliveryId = randomUUID();
  const claimToken = randomUUID();
  const approvalRequestId = randomUUID();
  const activityId = randomUUID();
  let polls = 0;
  let responseBody: unknown = null;
  const fixture = await backend(t, (path, body) => {
    if (path === `${deliveryId}/activities`) return { status: 202, body: { status: "pending_approval", approvalRequestId, id: activityId } };
    if (path === `/api/agent-pass/approval-requests/${approvalRequestId}`) {
      polls++;
      return { body: { id: approvalRequestId, approvalStatus: polls % 2 ? "pending" : "approved", decision: polls % 2 ? "PENDING_APPROVAL" : "ALLOWED", statusCode: polls % 2 ? null : 200, responseBody } };
    }
    if (path === `${deliveryId}/call`) {
      assert.deepEqual(body, { claimToken, query: "query LoggieApprovedActivity($id: String!) { agentActivity(id: $id) { id } }", variables: { id: activityId } });
      return { body: { data: { agentActivity: { id: activityId } } } };
    }
    if (path === `${deliveryId}/heartbeat`) return { status: 429, headers: { "retry-after": "2" } };
  });
  const config = fixture.configFor();
  const client = createLinearClient(await resolveAuth(config, { home: fixture.home, env: {} }), config.linear);
  const activity = { claimToken, key: randomUUID(), content: { type: "thought", body: "hi" } };
  assert.deepEqual(await client(`${deliveryId}/activities`, activity), { id: activityId, status: "SENT" });
  assert.equal(fixture.calls.filter(({ path }) => path === `${deliveryId}/call`).length, 1);
  responseBody = { data: { agentActivityCreate: { success: true, agentActivity: { id: activityId } } } };
  assert.deepEqual(await client(`${deliveryId}/activities`, activity), { id: activityId, status: "SENT" });
  responseBody = { data: { agentActivityCreate: { success: true, agentActivity: { id: randomUUID() } } } };
  await assert.rejects(client(`${deliveryId}/activities`, activity), /Invalid Linear backend response schema/);
  assert.equal(polls, 6);
  await assert.rejects(client(`${deliveryId}/heartbeat`, { claimToken }), (error: unknown) =>
    error instanceof LinearApiError && error.status === 429 && error.retryAfterMs === 2_000);
});

test("a stop rechecks the claim: a replayed stop is ignored, a real one aborts the OODA turn and requires reconciliation", async t => {
  const fixture = await backend(t);
  const delivery = fixture.add("stoppable");
  const entered = Promise.withResolvers<void>();
  const { runner, aborted, logs } = await fixture.start(async () => { entered.resolve(); return new Promise(() => {}); });
  await entered.promise;
  runner.handleEvent(stopEvent("stoppable"));
  await eventually(() => logs.some(m => m.includes("ignored a replayed stop")));
  runner.handleEvent(stopEvent("other-session"));
  delivery.stopped = true;
  runner.handleEvent(stopEvent("stoppable"));
  await eventually(() => delivery.status === "RECONCILIATION_REQUIRED");
  assert.deepEqual(aborted, ["ooda-1"]);
  assert.deepEqual(actions(fixture.calls, delivery.id), ["claim", "context", "activities:thought", "start", "heartbeat", "heartbeat", "finish:RECONCILIATION_REQUIRED"]);
  assert.ok(logs.some(m => m.includes("heartbeat rejected: HTTP_409")));
});

test("concurrency caps claims (0 = unlimited) and one Linear session runs one delivery at a time", async t => {
  for (const [concurrency, expected] of [[2, 2], [0, 3]] as const) {
    await t.test(`concurrency ${concurrency}`, async sub => {
      const fixture = await backend(sub);
      const all = [fixture.add(), fixture.add(), fixture.add()];
      const release = Promise.withResolvers<void>();
      let active = 0;
      await fixture.start(async input => {
        active++;
        await release.promise;
        return { text: "ok", runId: "r", sessionId: input.sessionId, runner: "f", model: "m", durationMs: 0 };
      }, { concurrency });
      await eventually(() => active === expected);
      await delay(30);
      assert.equal(active, expected);
      release.resolve();
      await eventually(() => all.every(d => d.status === "COMPLETED"));
    });
  }
  const fixture = await backend(t);
  const first = fixture.add("shared");
  const second = fixture.add("shared");
  const turns: string[] = [];
  const release = Promise.withResolvers<void>();
  await fixture.start(async input => {
    turns.push(input.ingressEventId ?? "");
    if (turns.length === 1) await release.promise;
    return { text: "ok", runId: "r", sessionId: input.sessionId, runner: "f", model: "m", durationMs: 0 };
  }, { concurrency: 0, retryMs: 10 });
  await eventually(() => turns.length === 1);
  await delay(30);
  assert.equal(second.status, "PENDING");
  release.resolve();
  await eventually(() => first.status === "COMPLETED" && second.status === "COMPLETED");
  assert.deepEqual(turns, ["e-1", "e-2"]);
});

test("a 401/403 from discovery aborts active runs; stop() aborts and awaits the rest", async t => {
  let denied = false;
  const fixture = await backend(t, path => path === "pending" && denied ? { status: 403 } : undefined);
  const delivery = fixture.add();
  const entered = Promise.withResolvers<void>();
  const { runner, aborted, logs } = await fixture.start(async () => { entered.resolve(); return new Promise(() => {}); });
  await entered.promise;
  denied = true;
  await runner.poll();
  await eventually(() => delivery.status === "RECONCILIATION_REQUIRED");
  assert.deepEqual(aborted, ["ooda-1"]);
  assert.ok(logs.some(m => m.includes("authorization failed (HTTP_403); active runs aborted")));

  const second = await backend(t);
  const pending = second.add();
  const started = Promise.withResolvers<void>();
  const run = await second.start(async () => { started.resolve(); return new Promise(() => {}); });
  await started.promise;
  await run.runner.stop();
  assert.equal(pending.status, "RECONCILIATION_REQUIRED");
  assert.deepEqual(run.aborted, ["ooda-1"]);
  const count = second.calls.length;
  await run.runner.poll();
  run.runner.handleEvent({ ...stopEvent(pending.session), type: "linear.agent.delivery", payload: { deliveryId: pending.id, sessionId: pending.session } });
  await delay(20);
  assert.equal(second.calls.length, count);
});

test("plugin wiring: Linear events bypass a blocked meeting turn and drive the runner while the cursor stays ordered", async t => {
  const fixture = await backend(t);
  const meetingRelease = Promise.withResolvers<void>();
  const turns: string[] = [];
  const tools: OodaTool[] = [];
  let service: OodaService | undefined;
  const cursorFile = join(fixture.home, "cursor.json");
  const host = {
    pluginConfig: {
      token: "linear-key", baseUrl: fixture.baseUrl, profileId: "profile", initialCursor: "0", cursorFile,
      linear: { enabled: true, pollIntervalMs: 0, discoveryRequestLimit: 0 },
    },
    workspace: join(fixture.home, "workspace"),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    commitIngress: (input: IngestMessageInput) => ({ accepted: true, sessionId: input.sessionKey, conversationId: "c", eventId: input.eventKey }),
    async dispatchAcceptedTurn(input: DispatchAcceptedTurnInput) {
      turns.push(input.sessionKey.includes(":meeting:") ? "meeting" : "linear");
      if (input.sessionKey.includes(":meeting:")) await meetingRelease.promise;
      return { text: "linear done", runId: "r", sessionId: input.sessionId, runner: "f", model: "m", durationMs: 0 };
    },
    async abortSession() { return true; },
  } as unknown as OodaHostContext;
  await plugin.register({
    host, registerService(value) { service = value; }, registerTool(tool) { tools.push(tool); },
    registerObservationSink() {}, registerRunner() {}, registerMedium() {}, registerWakeContributor() {},
  });
  assert.ok(service);
  const connected = new Promise<WebSocket>(resolve => fixture.wss.once("connection", resolve));
  await service.start();
  t.after(() => service?.stop());
  const socket = await connected;
  await eventually(() => fixture.calls.some(({ path }) => path === "pending"));
  socket.send(JSON.stringify({ type: "meeting.transcript.ready", cursor: "1", meetingId: "m1", profileId: "profile", payload: { transcript: "Hello" } }));
  await eventually(() => turns.includes("meeting"));
  const delivery = fixture.add("socket-session");
  socket.send(JSON.stringify({ type: "linear.agent.delivery", cursor: "2", profileId: "profile", payload: { agentProfileId: "profile", deliveryId: delivery.id, sessionId: "socket-session" } }));
  await eventually(() => delivery.status === "COMPLETED");
  assert.deepEqual(turns, ["meeting", "linear"]);
  assert.equal(tools.every(tool => tool.isAvailable?.({} as never)), true);
  const durable = async () => Object.values(JSON.parse(await readFile(cursorFile, "utf8")))[0];
  assert.equal(await durable(), "0");
  meetingRelease.resolve();
  for (let i = 0; i < 200 && await durable() !== "2"; i++) await delay(5);
  assert.equal(await durable(), "2");
});

const turn = (input: DispatchAcceptedTurnInput, text = "ok") => ({ text, runId: "r", sessionId: input.sessionId, runner: "f", model: "m", durationMs: 0 });

test("a per-delivery claim 403 or 503 skips only that delivery: active runs continue and later deliveries are claimed", async t => {
  const failures = new Map<string, number>();
  const fixture = await backend(t, path => {
    const status = failures.get(path.replace("/claim", ""));
    return path.endsWith("/claim") && status ? { status } : undefined;
  });
  const active = fixture.add("active");
  const entered = Promise.withResolvers<void>();
  const { runner, aborted, logs } = await fixture.start(async input => {
    if (input.principal.channelId !== "linear:active") return turn(input);
    entered.resolve();
    return new Promise(() => {});
  }, { concurrency: 2, discoveryRetryMs: 1 });
  await entered.promise;
  const forbidden = fixture.add("forbidden");
  const unavailable = fixture.add("unavailable");
  const healthy = fixture.add("healthy");
  failures.set(forbidden.id, 403).set(unavailable.id, 503);
  await runner.poll();
  await eventually(() => healthy.status === "COMPLETED");
  assert.deepEqual([active.status, forbidden.status, unavailable.status], ["STARTED", "PENDING", "PENDING"]);
  assert.deepEqual(aborted, []);
  assert.ok(logs.some(m => m.includes(`${forbidden.id} claim was forbidden (HTTP_403)`)));
  assert.ok(!logs.some(m => m.includes("active runs aborted")));
});

test("heartbeat 429 without Retry-After retries inside the lease; failures past leaseMs expire and abort the run", async t => {
  const ids = { healthy: "", failing: "" };
  const beats = { healthy: 0, failing: 0 };
  const fixture = await backend(t, path => {
    if (path === `${ids.healthy}/heartbeat`) return beats.healthy++ === 0 ? { status: 429 } : undefined;
    if (path === `${ids.failing}/heartbeat`) { beats.failing++; return { status: 503 }; }
  });
  const healthy = fixture.add("healthy");
  const failing = fixture.add("failing");
  Object.assign(ids, { healthy: healthy.id, failing: failing.id });
  const release = Promise.withResolvers<void>();
  const { aborted, logs } = await fixture.start(async input => { await release.promise; return turn(input); },
    { concurrency: 0, leaseMs: 200, heartbeatMs: 50 });
  await eventually(() => failing.status === "RECONCILIATION_REQUIRED");
  assert.ok(beats.failing >= 2);
  assert.equal(aborted.length, 1);
  assert.ok(logs.some(m => m.includes(`${failing.id} aborted: Linear lease renewal deadline expired; HTTP_503`)));
  await delay(100);
  assert.equal(healthy.status, "STARTED");
  release.resolve();
  await eventually(() => healthy.status === "COMPLETED");
  assert.ok(beats.healthy >= 3);
  assert.equal(aborted.length, 1);
});

test("turns get the run signal for queued cancellation, noReply posts no sentinel, and an ambiguous COMPLETED is never contradicted", async t => {
  const ambiguousIds = new Set<string>();
  const fixture = await backend(t, (path, body) =>
    path.endsWith("/finish") && body?.status === "COMPLETED" && ambiguousIds.has(path.split("/")[0]) ? { status: 500 } : undefined);
  const quiet = fixture.add("quiet");
  const queued = fixture.add("queued");
  const ambiguous = fixture.add("ambiguous");
  ambiguousIds.add(ambiguous.id);
  const signals = new Map<string, AbortSignal | undefined>();
  const { runner, logs } = await fixture.start(async input => {
    const channel = input.principal.channelId ?? "";
    signals.set(channel, (input as DispatchAcceptedTurnInput & { signal?: AbortSignal }).signal);
    // A host that queues the turn behind another drops it once this signal aborts.
    if (channel === "linear:queued") return new Promise(() => {});
    return { ...turn(input, "NO_REPLY"), noReply: channel === "linear:quiet" };
  }, { concurrency: 0, retryMs: 10 });
  await eventually(() => signals.has("linear:queued"));
  const queuedSignal = signals.get("linear:queued");
  assert.ok(queuedSignal instanceof AbortSignal && !queuedSignal.aborted);
  queued.stopped = true;
  runner.handleEvent(stopEvent("queued"));
  await eventually(() => queued.status === "RECONCILIATION_REQUIRED");
  assert.equal(queuedSignal.aborted, true);

  await eventually(() => quiet.status === "COMPLETED");
  const reply = fixture.calls.find(({ path, body }) => path === `${quiet.id}/activities` && (body?.content as { type: string }).type === "response");
  assert.equal((reply?.body?.content as { body: string }).body, "Agent run completed without a text response.");

  await eventually(() => logs.some(m => m.includes(`${ambiguous.id} could not confirm COMPLETED: HTTP_500`)));
  assert.deepEqual(actions(fixture.calls, ambiguous.id), ["claim", "context", "activities:thought", "start", "activities:response", "finish:COMPLETED", "finish:COMPLETED"]);
});

test("quiesced daemon (canAccept=false) skips claiming Linear deliveries, and aborted pre-dispatch settles denied ingress", async t => {
  const fixture = await backend(t);
  const delivery = fixture.add("quiesced-session");
  let open = false;
  const settled: string[] = [];
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const config = fixture.configFor({ pollIntervalMs: 0, retryMs: 10, discoveryRetryMs: 25 });
  const client = await resolveAuth(config, { home: fixture.home, env: {} });
  const cfg = config.linear;
  const linearClient = createLinearClient(client, cfg);
  const runs = new LinearRuns();
  const dispatch = createLinearDispatcher({
    client,
    config: cfg,
    runs,
    host: {
      commitIngress: (input) => ({ accepted: true, sessionId: `s:${input.sessionKey}`, eventId: `ev:${input.eventKey}`, conversationId: "c", seq: 1 }),
      dispatchTurn: async (input) => turn(input, "done after resume"),
      settleDeniedIngress: (eventId) => { settled.push(eventId); return true; },
    },
  });
  const runner = createLinearRunner({ client: linearClient, config: cfg, profileId: "profile", logger, canAccept: () => open, dispatch });
  t.after(() => runner.stop());

  // While quiesced (open = false), polling must NOT claim the delivery.
  await runner.poll();
  await delay(50);
  assert.equal(delivery.status, "PENDING", "quiesced daemon never claims pending Linear deliveries");
  assert.deepEqual(actions(fixture.calls, delivery.id), []);

  // Reopening admission with pollIntervalMs=0 automatically recovers and completes the retained delivery!
  open = true;
  await eventually(() => delivery.status === "COMPLETED");

  // Pre-dispatch abort settles the queued ingress row instead of stranding it.
  const ac2 = new AbortController();
  const dispatch2 = createLinearDispatcher({
    client,
    config: cfg,
    runs,
    host: {
      commitIngress: (input) => { ac2.abort(new Error("mid-commit abort")); return { accepted: true, sessionId: `s:${input.sessionKey}`, eventId: "ev-stuck", conversationId: "c", seq: 1 }; },
      dispatchTurn: async () => { throw new Error("should not dispatch"); },
      settleDeniedIngress: (eventId) => { settled.push(eventId); return true; },
    },
  });
  await assert.rejects(dispatch2({
    context: { deliveryId: "d-abort-2", sessionId: "s-abort-2", connectionSlug: "linear", instructions: "do", context: {}, communicationEnabled: false },
    claimToken: "t-abort-2",
    signal: ac2.signal,
  }));
  assert.deepEqual(settled, ["ev-stuck"], "pre-dispatch abort settles queued ingress row");
});
