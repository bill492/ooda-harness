import type { JsonSchemaObject, OodaTool, ToolCallContext, ToolExecutionResult } from "@unblocklabs/ooda-sdk";
import { pendingApprovalId, waitForAgentPassApproval } from "./agent-pass-approval.ts";
import { LoggieHttpError, readResponseText, type LoggieClient } from "./auth.ts";
import type { LoggieConfig } from "./config.ts";
import { isLinearSessionKey, type LinearRuns } from "./linear/run-context.ts";
import { record } from "./state.ts";

export interface LoggieToolRuntime {
  readonly toolsEnabled: boolean;
  readonly client: LoggieClient;
  readonly config: LoggieConfig;
  readonly linearRuns: LinearRuns;
  /** Aborted on reload, credential rotation, tool disablement or service stop. */
  readonly signal: AbortSignal;
}

const SLUG = "^[a-zA-Z0-9][a-zA-Z0-9_-]*$";
const str = (description?: string): JsonSchemaObject => ({ type: "string", ...(description ? { description } : {}) });
const DISCOVER: JsonSchemaObject = {
  type: "object", additionalProperties: false,
  properties: {
    connection: { type: "string", pattern: SLUG, description: "Connection slug; omit to list connections" },
    path: str("Relative API path for endpoint schema discovery (requires connection and method)"),
    method: str("HTTP method filter, or the endpoint method for schema discovery"),
    search: str(), limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0 },
    graphqlType: { type: "string", enum: ["query", "mutation"] }, operation: str("GraphQL operation name"),
  },
};
const CALL: JsonSchemaObject = {
  type: "object", additionalProperties: false, required: ["connection"],
  properties: {
    connection: { type: "string", pattern: SLUG },
    path: { type: "string", default: "/" },
    method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], default: "GET" },
    query: { type: "object", additionalProperties: { type: "string" } },
    body: { description: "JSON request body" },
  },
};
const GRAPHQL: JsonSchemaObject = {
  type: "object", additionalProperties: false, required: ["query"],
  properties: { query: { type: "string", minLength: 1 }, variables: { type: "object" }, operationName: { type: "string" } },
};

/** Validates the subset of JSON Schema these tools declare; applies defaults. */
function validate(schema: JsonSchemaObject, raw: unknown, name = "input"): Record<string, unknown> {
  const input = record(raw);
  if (!input) throw new Error(`Invalid ${name}`);
  const props = schema.properties ?? {};
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(input)) if (!(key in props)) throw new Error(`Unknown ${name} field: ${key}`);
  for (const key of schema.required ?? []) if (input[key] === undefined) throw new Error(`Missing ${name} field: ${key}`);
  for (const [key, prop] of Object.entries(props)) {
    const value = input[key] === undefined ? prop.default : input[key];
    if (value === undefined) continue;
    const ok = prop.type === undefined ? true
      : prop.type === "string" ? typeof value === "string" && value.length >= Number(prop.minLength ?? 0) &&
        (prop.pattern === undefined || new RegExp(prop.pattern as string).test(value)) && (!prop.enum || prop.enum.includes(value))
      : prop.type === "integer" ? Number.isSafeInteger(value) && (value as number) >= (prop.minimum ?? -Infinity) && (value as number) <= (prop.maximum ?? Infinity)
      : prop.type === "object" ? !!record(value) && (typeof prop.additionalProperties !== "object" ||
        Object.values(value as object).every(item => typeof item === "string"))
      : false;
    if (!ok) throw new Error(`Invalid ${name} field: ${key}`);
    output[key] = value;
  }
  return output;
}

function proxyPath(connection: string, path: string): string {
  const invalid = () => new Error("Use a relative API path without a query string");
  // URL parsing strips tabs and newlines, so "/.\t./" would otherwise normalize to "/../".
  if (/[\x00-\x20\x7f]/.test(path)) throw invalid();
  let decoded: string;
  try { decoded = decodeURIComponent(path); }
  catch { throw invalid(); }
  if (/[\x00-\x1f\x7f]/.test(decoded) || !decoded.startsWith("/") || decoded.startsWith("//") || /[\\?#]/.test(decoded) ||
      decoded.split("/").some(part => part === ".." || part === ".")) throw invalid();
  const base = `/api/proxy/${connection}`;
  const proxied = `${base}${path === "/" ? "" : path}`;
  const resolved = new URL(proxied, "https://loggie.invalid");
  if (resolved.search !== "" || resolved.hash !== "" || (resolved.pathname !== base && !resolved.pathname.startsWith(`${base}/`))) throw invalid();
  return proxied;
}

async function send(runtime: LoggieToolRuntime, path: string, init: { method?: string; body?: unknown; signal?: AbortSignal }) {
  const { tools } = runtime.config;
  const response = await runtime.client.request(path, {
    method: init.method ?? "GET", signal: init.signal, headers: { "content-type": "application/json" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }, tools.timeoutMs);
  return { status: response.status, text: await readResponseText(response, tools.maxResponseBytes) };
}

async function request(runtime: LoggieToolRuntime, path: string, init: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<ToolExecutionResult> {
  let response = await send(runtime, path, init);
  let approvalBody: unknown;
  if (response.status === 202) {
    try { approvalBody = JSON.parse(response.text); } catch { /* Ordinary provider 202 responses need not be JSON. */ }
  }
  if (pendingApprovalId(approvalBody)) {
    const { tools } = runtime.config;
    const approved = await waitForAgentPassApproval({
      body: approvalBody, signal: init.signal, pollIntervalMs: tools.approvalPollIntervalMs, timeoutMs: tools.approvalTimeoutMs,
      poll: async (pollPath, signal) => {
        const result = await send(runtime, pollPath, { signal });
        if (result.status !== 200) throw new LoggieHttpError(result.status);
        return JSON.parse(result.text) as unknown;
      },
    });
    response = { status: approved.status, text: JSON.stringify(approved.body) ?? "" };
  }
  return { content: [{ type: "text", text: `HTTP ${response.status}\n${response.text}` }], isError: response.status < 200 || response.status >= 300 };
}

/** Tools read the live runtime on every call, so hot reload swaps credentials, limits and Linear runs in place. */
export function createLoggieTools(getRuntime: () => LoggieToolRuntime | undefined): OodaTool[] {
  const resolve = (ctx: ToolCallContext) => {
    const runtime = getRuntime();
    const run = runtime?.linearRuns.get(ctx.sessionKey);
    // A stopped Linear session must never fall back to an unscoped standalone call.
    if (!run && isLinearSessionKey(ctx.sessionKey)) throw new Error("Linear run is no longer active");
    if (!runtime?.toolsEnabled) throw new Error("Loggie tools are unavailable");
    run?.signal.throwIfAborted();
    const signals = [runtime.signal, ctx.signal, run?.signal].filter((signal): signal is AbortSignal => signal !== undefined);
    return { runtime, run, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] };
  };
  const isAvailable = () => getRuntime()?.toolsEnabled === true;
  return [
    {
      name: "loggie_discover", label: "Discover Loggie operations", readOnly: true, isAvailable, parameters: DISCOVER,
      description: "Discover connections and allowed operations for your Loggie agent profile. Supply connection to list its operations; add path and method for request schema, and graphqlType + operation for GraphQL details.",
      async execute(params, ctx) {
        const input = validate(DISCOVER, params);
        const { runtime, signal } = resolve(ctx);
        const query = new URLSearchParams();
        let path = "/api/discover";
        if (input.path !== undefined) {
          if (!input.connection || !input.method) throw new Error("Endpoint discovery requires connection and method");
          path = proxyPath(input.connection as string, input.path as string);
          query.set("_discover", "true");
          query.set("_method", input.method as string);
          if (input.graphqlType && input.operation) {
            query.set("_graphql_type", input.graphqlType as string);
            query.set("_graphql_operation", input.operation as string);
          }
        } else {
          if (input.connection) path += `/${input.connection as string}`;
          for (const key of ["search", "method", "limit", "offset"]) if (input[key] !== undefined) query.set(key, String(input[key]));
        }
        const qs = query.toString();
        return request(runtime, qs ? `${path}?${qs}` : path, { signal });
      },
    },
    {
      name: "loggie_call", label: "Call a Loggie connection", isAvailable, parameters: CALL,
      description: "Call a discovered API operation through your Loggie profile permissions, policies, approvals and response redaction. For GraphQL use POST / and a JSON body with query and variables. Linear app identity and active run are selected automatically. A timeout may hide a completed write; inspect before retrying.",
      async execute(params, ctx) {
        const input = validate(CALL, params);
        const { runtime, run, signal } = resolve(ctx);
        const connection = input.connection as string;
        const path = input.path as string;
        const method = input.method as string;
        const query = (input.query ?? {}) as Record<string, string>;
        if (run && connection.toLowerCase() === run.connectionSlug.toLowerCase()) {
          if (!["/", "/graphql"].includes(path) || method !== "POST" || Object.keys(query).length) {
            throw new Error("Linear calls require POST / or /graphql with a GraphQL body");
          }
          return request(runtime, `/api/linear-agent/deliveries/${run.deliveryId}/call`, {
            method: "POST", signal, body: { ...validate(GRAPHQL, input.body, "GraphQL body"), claimToken: run.claimToken },
          });
        }
        if ((method === "GET" || method === "HEAD") && input.body !== undefined) throw new Error("GET and HEAD requests cannot include a body");
        const qs = new URLSearchParams(query).toString();
        const target = proxyPath(connection, path);
        return request(runtime, qs ? `${target}?${qs}` : target, { method, body: input.body, signal });
      },
    },
  ];
}
