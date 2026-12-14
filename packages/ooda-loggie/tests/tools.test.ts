import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { OodaHostContext, OodaService, OodaTool, ToolCallContext } from "@unblocklabs/ooda-sdk";
import { waitForAgentPassApproval } from "../src/agent-pass-approval.ts";
import { LoggieHttpError, LoggieRequestError, resolveAuth } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import plugin from "../src/index.ts";
import { LinearRuns } from "../src/linear/run-context.ts";
import { createLoggieTools, type LoggieToolRuntime } from "../src/tools.ts";

type Reply = { status?: number; body?: unknown; raw?: string };
interface Seen { method?: string; url?: string; auth?: string; body?: unknown }

async function server(t: TestContext, route: (req: IncomingMessage, body: unknown) => Reply) {
  const seen: Seen[] = [];
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    const reply = route(req, body);
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" }).end(reply.raw ?? JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert(address && typeof address !== "string");
  const home = await mkdtemp(join(tmpdir(), "ooda-loggie-tools-"));
  t.after(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    seen, baseUrl, home,
    async tools(raw: Record<string, unknown> = {}, runs = new LinearRuns()) {
      const config = parseConfig({ token: "tools-key", baseUrl, meetings: { enabled: false }, tools: { enabled: true, approvalPollIntervalMs: 1, ...raw } }, home);
      const runtime: LoggieToolRuntime = { toolsEnabled: true, client: await resolveAuth(config, { home, env: {} }), config, linearRuns: runs, signal: new AbortController().signal };
      const [discover, call] = createLoggieTools(() => runtime);
      return { discover, call, runs };
    },
  };
}

const ctx = (sessionKey = "agent:main", signal?: AbortSignal) => ({ sessionKey, signal } as ToolCallContext);
const text = (result: Awaited<ReturnType<OodaTool["execute"]>>) => (result.content[0] as { text: string }).text;
const linearKey = `loggie:${"a".repeat(64)}:linear:${"b".repeat(64)}`;

test("parse defaults: tools follow other features unless explicit; 0 limits are accepted", () => {
  assert.equal(parseConfig({}).tools.enabled, true);
  assert.equal(parseConfig({ meetings: { enabled: false } }).tools.enabled, false);
  assert.equal(parseConfig({ meetings: { enabled: false }, linear: { enabled: true } }).tools.enabled, true);
  assert.equal(parseConfig({ tools: { enabled: false } }).tools.enabled, false);
  assert.equal(parseConfig({ meetings: { enabled: false }, tools: { enabled: true } }).tools.enabled, true);
  const zero = parseConfig({ requestTimeoutMs: 9_000, tools: { timeoutMs: 0, maxResponseBytes: 0, approvalTimeoutMs: 0 },
    linear: { concurrency: 0, pollIntervalMs: 0, requestTimeoutMs: 0, maxResponseChars: 0, discoveryRequestLimit: 0, leaseMs: 10_000 } });
  assert.deepEqual([zero.tools.timeoutMs, zero.linear.concurrency, zero.linear.heartbeatMs, parseConfig({ requestTimeoutMs: 9_000 }).linear.requestTimeoutMs], [0, 0, 2_500, 9_000]);
  assert.deepEqual([parseConfig({}).linear.heartbeatMs, parseConfig({ linear: { leaseMs: 2 } }).linear.heartbeatMs], [15_000, 1]);
  assert.equal(parseConfig({ linear: { leaseMs: 1_000, heartbeatMs: 999 } }).linear.heartbeatMs, 999);
  for (const linear of [{ leaseMs: 1_000, heartbeatMs: 2_000 }, { leaseMs: 1_000, heartbeatMs: 1_000 }]) assert.throws(() => parseConfig({ linear }), /heartbeatMs/);
  assert.throws(() => parseConfig({ linear: { leaseMs: 1 } }), /leaseMs/);
  assert.equal(parseConfig({}).linear.lane, "subagent");
  assert.throws(() => parseConfig({ linear: { lane: "user" } }), /lane/);
  assert.throws(() => parseConfig({ tools: { approvalPollIntervalMs: 0 } }), /approvalPollIntervalMs/);
});

test("loggie_discover lists connections, operations and endpoint schemas, and rejects unsafe paths", async t => {
  const fixture = await server(t, () => ({ body: { ok: true } }));
  const { discover } = await fixture.tools();
  assert.equal(discover.readOnly, true);
  assert.equal(text(await discover.execute({}, ctx())), 'HTTP 200\n{"ok":true}');
  await discover.execute({ connection: "github", search: "issues", method: "GET", limit: 5, offset: 0 }, ctx());
  await discover.execute({ connection: "linear", path: "/graphql", method: "POST", graphqlType: "query", operation: "issue" }, ctx());
  assert.deepEqual(fixture.seen.map(({ url }) => url), [
    "/api/discover",
    "/api/discover/github?search=issues&method=GET&limit=5&offset=0",
    "/api/proxy/linear/graphql?_discover=true&_method=POST&_graphql_type=query&_graphql_operation=issue",
  ]);
  assert.ok(fixture.seen.every(({ auth }) => auth === "Bearer tools-key"));
  for (const path of ["/../admin", "/a/./b", "//evil", "/a%2F..%2Fb", "/a?x=1", "/a#x", "/a\\b", "/%zz", "relative",
    "/.\t./.\t./agent/control-bundle", "/.\n./linear/graphql", "/.\r./x", "/.%09./x", "/a b", "/a\x7f"]) {
    await assert.rejects(discover.execute({ connection: "github", path, method: "GET" }, ctx()), /relative API path/, path);
  }
  await assert.rejects(discover.execute({ connection: "github", path: "/repos" }, ctx()), /requires connection and method/);
  await assert.rejects(discover.execute({ connection: "../x" }, ctx()), /Invalid input field: connection/);
  await assert.rejects(discover.execute({ limit: 101 }, ctx()), /Invalid input field: limit/);
  await assert.rejects(discover.execute({ extra: 1 }, ctx()), /Unknown input field/);
  const { call } = await fixture.tools();
  await assert.rejects(call.execute({ connection: "github", path: "/.\t./.\t./agent/control-bundle", method: "POST", body: {} }, ctx()), /relative API path/);
  for (const method of ["GET", "HEAD"]) {
    await assert.rejects(call.execute({ connection: "github", path: "/repos", method, body: { a: 1 } }, ctx()), /GET and HEAD requests cannot include a body/);
  }
  assert.equal(fixture.seen.length, 3);
});

test("loggie_call proxies requests, waits for Agent Pass approval and enforces response limits", async t => {
  const approvalRequestId = randomUUID();
  let deniedApprovalRequestId = randomUUID();
  while (deniedApprovalRequestId === approvalRequestId) deniedApprovalRequestId = randomUUID();
  let polls = 0;
  const fixture = await server(t, req => {
    if (req.url === "/api/proxy/mail/send") return { status: 202, body: { status: "pending_approval", approvalRequestId } };
    if (req.url === "/api/proxy/denied/send") return { status: 202, body: { status: "pending_approval", approvalRequestId: deniedApprovalRequestId } };
    if (req.url?.startsWith("/api/agent-pass/approval-requests/")) {
      const id = req.url.split("/").pop();
      if (id !== approvalRequestId) return { body: { id, approvalStatus: "rejected", decision: "DENIED", statusCode: null, responseBody: null } };
      polls++;
      return { body: polls < 3
        ? { id, approvalStatus: polls === 1 ? "pending" : "approved", decision: "PENDING_APPROVAL", statusCode: null, responseBody: null }
        : { id, approvalStatus: "approved", decision: "ALLOWED", statusCode: 201, responseBody: { sent: true } } };
    }
    if (req.url === "/api/proxy/plain/accepted") return { status: 202, raw: "queued" };
    if (req.url?.startsWith("/api/proxy/big")) return { raw: "x".repeat(64) };
    if (req.url?.startsWith("/api/proxy/missing")) return { status: 404, body: { error: "nope" } };
    return { body: { echoed: true } };
  });
  const { call } = await fixture.tools();
  assert.equal(call.readOnly, undefined);
  const result = await call.execute({ connection: "github", path: "/repos/a/b/issues", method: "POST", query: { state: "open" }, body: { title: "T" } }, ctx());
  assert.deepEqual(result, { content: [{ type: "text", text: 'HTTP 200\n{"echoed":true}' }], isError: false });
  assert.deepEqual(fixture.seen[0], { method: "POST", url: "/api/proxy/github/repos/a/b/issues?state=open", auth: "Bearer tools-key", body: { title: "T" } });
  assert.equal(text(await call.execute({ connection: "mail", path: "/send", method: "POST", body: {} }, ctx())), 'HTTP 201\n{"sent":true}');
  assert.equal(polls, 3);
  await assert.rejects(call.execute({ connection: "denied", path: "/send", method: "POST" }, ctx()), /Loggie approval rejected/);
  assert.equal(text(await call.execute({ connection: "plain", path: "/accepted" }, ctx())), "HTTP 202\nqueued");
  assert.equal((await call.execute({ connection: "missing" }, ctx())).isError, true);
  assert.equal(fixture.seen.at(-1)?.url, "/api/proxy/missing");

  const limited = await fixture.tools({ maxResponseBytes: 16 });
  await assert.rejects(limited.call.execute({ connection: "big" }, ctx()), /exceeds the configured size limit/);
  const unlimited = await fixture.tools({ maxResponseBytes: 0, timeoutMs: 0 });
  assert.equal(text(await unlimited.call.execute({ connection: "big" }, ctx())), `HTTP 200\n${"x".repeat(64)}`);
  const aborted = new AbortController();
  aborted.abort(new Error("turn cancelled"));
  await assert.rejects(call.execute({ connection: "github" }, ctx("agent:main", aborted.signal)), /turn cancelled/);
});

test("Linear sessions route GraphQL through the active claim and fail closed once the run ends", async t => {
  const fixture = await server(t, () => ({ body: { data: { viewer: { id: "me" } } } }));
  const { call, discover, runs } = await fixture.tools();
  const deliveryId = randomUUID();
  const claimToken = randomUUID();
  const run = new AbortController();
  const graphql = { query: "query { viewer { id } }", variables: { a: 1 } };
  await runs.with(linearKey, { deliveryId, claimToken, connectionSlug: "linear", signal: run.signal }, async () => {
    assert.equal(text(await call.execute({ connection: "linear", path: "/", method: "POST", body: graphql }, ctx(linearKey))), 'HTTP 200\n{"data":{"viewer":{"id":"me"}}}');
    for (const params of [
      { connection: "linear", path: "/issues", method: "POST", body: graphql },
      { connection: "linear", path: "/graphql", method: "GET", body: graphql },
      { connection: "linear", path: "/", method: "POST", query: { a: "b" }, body: graphql },
    ]) await assert.rejects(call.execute(params, ctx(linearKey)), /Linear calls require POST/);
    await assert.rejects(call.execute({ connection: "linear", path: "/graphql", method: "POST", body: { ...graphql, claimToken: "x" } }, ctx(linearKey)), /GraphQL body/);
    await assert.rejects(call.execute({ connection: "linear", path: "/", method: "POST", body: { query: "" } }, ctx(linearKey)), /GraphQL body/);
    await call.execute({ connection: "github", path: "/user" }, ctx(linearKey));
    run.abort(new Error("lease lost"));
    await assert.rejects(call.execute({ connection: "github" }, ctx(linearKey)), /lease lost/);
  });
  assert.deepEqual(fixture.seen.map(({ url, body }) => [url, body]), [
    [`/api/linear-agent/deliveries/${deliveryId}/call`, { ...graphql, claimToken }],
    ["/api/proxy/github/user", undefined],
  ]);
  for (const tool of [call, discover]) {
    await assert.rejects(tool.execute({ connection: "linear" }, ctx(linearKey)), /Linear run is no longer active/);
  }
  assert.equal(fixture.seen.length, 2);
});

test("registered tools follow the live runtime: unavailable until started, toggled and re-keyed by hot reload", async t => {
  const fixture = await server(t, () => ({ body: [] }));
  const tools: OodaTool[] = [];
  let service: OodaService | undefined;
  const base = { baseUrl: fixture.baseUrl, cursorFile: join(fixture.home, "cursor.json"), meetings: { enabled: false } };
  const host = { pluginConfig: { ...base, token: "first-key", tools: { enabled: true } }, logger: { debug() {}, info() {}, warn() {}, error() {} } } as unknown as OodaHostContext;
  await plugin.register({
    host, registerService(value) { service = value; }, registerTool(tool) { tools.push(tool); },
    registerObservationSink() {}, registerRunner() {}, registerMedium() {}, registerWakeContributor() {},
  });
  assert.ok(service);
  t.after(() => service?.stop());
  const [discover, call] = tools;
  assert.deepEqual(tools.map(({ name }) => name), ["loggie_discover", "loggie_call"]);
  const available = () => tools.map(tool => tool.isAvailable?.({} as never));
  assert.deepEqual(available(), [false, false]);
  await assert.rejects(discover.execute({}, ctx()), /unavailable/);
  await service.start();
  assert.deepEqual(available(), [true, true]);
  await discover.execute({}, ctx());
  await service.onConfigReload?.({ ...base, token: "second-key", tools: { enabled: true } });
  await call.execute({ connection: "github" }, ctx());
  assert.deepEqual(fixture.seen.map(({ auth }) => auth), ["Bearer first-key", "Bearer second-key"]);
  await service.onConfigReload?.({ ...base, token: "second-key" });
  assert.deepEqual(available(), [false, false]);
  await assert.rejects(call.execute({ connection: "github" }, ctx()), /unavailable/);
  assert.equal(fixture.seen.length, 2);
});

test("approval waits retry transient poll failures until approved, and stop on denials or auth errors", async t => {
  const approvalRequestId = randomUUID();
  const pending = { id: approvalRequestId, approvalStatus: "pending", decision: "PENDING_APPROVAL", statusCode: null, responseBody: null };
  const approved = { ...pending, approvalStatus: "approved", decision: "ALLOWED", statusCode: 200, responseBody: { ok: true } };
  const wait = (replies: Array<unknown>) => {
    let polls = 0;
    const promise = waitForAgentPassApproval({
      body: { status: "pending_approval", approvalRequestId }, pollIntervalMs: 1, timeoutMs: 5_000,
      poll: async () => {
        const reply = replies[Math.min(polls++, replies.length - 1)];
        if (reply instanceof Error) throw reply;
        return reply;
      },
    });
    return { promise, polls: () => polls };
  };
  const recovered = wait([new LoggieRequestError(), new LoggieHttpError(503), new TypeError("fetch failed"), pending, approved]);
  assert.deepEqual(await recovered.promise, { status: 200, body: { ok: true } });
  assert.equal(recovered.polls(), 5);
  const forbidden = wait([new LoggieHttpError(403), approved]);
  await assert.rejects(forbidden.promise, /HTTP 403/);
  assert.equal(forbidden.polls(), 1);
  const denied = wait([{ ...pending, decision: "DENIED" }, approved]);
  await assert.rejects(denied.promise, /Loggie approval denied/);
  assert.equal(denied.polls(), 1);

  let polls = 0;
  const fixture = await server(t, req => {
    if (req.url === "/api/proxy/mail/send") return { status: 202, body: { status: "pending_approval", approvalRequestId } };
    polls++;
    return polls === 1 ? { status: 503, body: {} } : { body: approved };
  });
  const { call } = await fixture.tools();
  assert.equal(text(await call.execute({ connection: "mail", path: "/send", method: "POST", body: {} }, ctx())), 'HTTP 200\n{"ok":true}');
  assert.equal(polls, 2);
});

test("a pending standalone approval ends on config reload and service stop, with no further polls on the old credential", { timeout: 10_000 }, async t => {
  const approvalRequestId = randomUUID();
  const fixture = await server(t, req => req.url === "/api/proxy/mail/send"
    ? { status: 202, body: { status: "pending_approval", approvalRequestId } }
    : { body: { id: approvalRequestId, approvalStatus: "pending", decision: "PENDING_APPROVAL", statusCode: null, responseBody: null } });
  const tools: OodaTool[] = [];
  let service: OodaService | undefined;
  const base = { baseUrl: fixture.baseUrl, cursorFile: join(fixture.home, "cursor.json"), meetings: { enabled: false } };
  const host = { pluginConfig: { ...base, token: "first-key", tools: { enabled: true, approvalPollIntervalMs: 5 } }, logger: { debug() {}, info() {}, warn() {}, error() {} } } as unknown as OodaHostContext;
  await plugin.register({
    host, registerService(value) { service = value; }, registerTool(tool) { tools.push(tool); },
    registerObservationSink() {}, registerRunner() {}, registerMedium() {}, registerWakeContributor() {},
  });
  assert.ok(service);
  t.after(() => service?.stop());
  const call = tools[1];
  const polled = (auth: string) => fixture.seen.filter(seen => seen.auth === auth && seen.url?.startsWith("/api/agent-pass/")).length;
  const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check()); };
  await service.start();

  const reloaded = call.execute({ connection: "mail", path: "/send", method: "POST", body: {} }, ctx());
  await until(() => polled("Bearer first-key") >= 2);
  await service.onConfigReload?.({ ...base, token: "second-key", tools: { enabled: true, approvalPollIntervalMs: 5 } });
  await assert.rejects(reloaded, /aborted/);
  const firstPolls = polled("Bearer first-key");

  const stopped = call.execute({ connection: "mail", path: "/send", method: "POST", body: {} }, ctx());
  await until(() => polled("Bearer second-key") >= 2);
  await service.stop();
  await assert.rejects(stopped, /aborted/);
  const secondPolls = polled("Bearer second-key");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual([polled("Bearer first-key"), polled("Bearer second-key")], [firstPolls, secondPolls]);
});
