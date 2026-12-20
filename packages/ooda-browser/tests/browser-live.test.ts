import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import type { ToolCallContext } from "@unblocklabs/ooda-sdk";
import { BrowserExecSessionStore, createBrowserExecTool, resolveBrowserExecConfig } from "../src/exec.ts";
import { createBrowserLiveTool, createSseEventParser, resolveBrowserLiveConfig, resolveBrowserLiveEndpoint } from "../src/live.ts";
import { BrowserManager } from "../src/manager.ts";

function makeCtx(workspace: string, sessionId = "s-live"): ToolCallContext {
  return {
    agentId: "ooda",
    sessionId,
    sessionKey: `cli:${sessionId}`,
    conversationId: `conv:${sessionId}`,
    runId: "run-live-1",
    lane: "cli",
    principal: { medium: "cli", chatType: "internal", userId: "tester", userName: "Tester" },
    workspace,
  };
}

function findChrome() {
  const bundled = chromium.executablePath();
  if (existsSync(bundled)) return { executablePath: undefined, bundled: true };
  const systemChrome = [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((candidate) => existsSync(candidate));
  assert.ok(systemChrome, "Chrome/Chromium binary required");
  return { executablePath: systemChrome, bundled: false };
}

test("resolveBrowserLiveConfig and resolveBrowserLiveEndpoint support unlimited 0 caps and codex-lb/OpenAI routing", () => {
  const unlimited = resolveBrowserLiveConfig({
    live: { maxTurns: 0, maxActions: 0, maxDurationMs: 0, execTimeoutMs: 0, maxContextImages: 0, maxResultChars: 0 },
  });
  assert.equal(unlimited.maxTurns, 0);
  assert.equal(unlimited.maxActions, 0);
  assert.equal(unlimited.maxDurationMs, 0);
  assert.equal(unlimited.execTimeoutMs, 0);
  assert.equal(unlimited.maxContextImages, 0);
  assert.equal(unlimited.maxResultChars, 0);
  assert.equal(unlimited.model, "gpt-6.3-astra");
  assert.equal(unlimited.includeFinalScreenshot, false);

  const prevCodex = process.env.CODEX_LB_API_KEY;
  const prevCodexBase = process.env.CODEX_LB_BASE_URL;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  try {
    process.env.CODEX_LB_API_KEY = "sk-codex-lb";
    process.env.CODEX_LB_BASE_URL = "https://codex.unblocklabs.ai/backend-api/codex";
    process.env.OPENAI_API_KEY = "sk-openai-direct";
    const ep1 = resolveBrowserLiveEndpoint(resolveBrowserLiveConfig());
    assert.equal(ep1.apiKey, "sk-codex-lb");
    assert.equal(ep1.baseUrl, "https://codex.unblocklabs.ai/backend-api/codex");

    delete process.env.CODEX_LB_API_KEY;
    const ep2 = resolveBrowserLiveEndpoint(resolveBrowserLiveConfig());
    assert.equal(ep2.apiKey, "sk-openai-direct");
    assert.equal(ep2.baseUrl, "https://api.openai.com/v1");

    const ep3 = resolveBrowserLiveEndpoint(resolveBrowserLiveConfig({ live: { apiKeyEnv: "OPENAI_API_KEY" } }));
    assert.equal(ep3.apiKey, "sk-openai-direct");
    assert.equal(ep3.baseUrl, "https://api.openai.com/v1");

    // Explicit apiKeyEnv that is unset must throw instead of silently falling back to OPENAI_API_KEY.
    delete process.env.MISSING_CUSTOM_BROWSER_KEY;
    assert.throws(
      () => resolveBrowserLiveEndpoint(resolveBrowserLiveConfig({ live: { apiKeyEnv: "MISSING_CUSTOM_BROWSER_KEY" } })),
      /Missing configured API key env/,
    );
  } finally {
    if (prevCodex !== undefined) process.env.CODEX_LB_API_KEY = prevCodex; else delete process.env.CODEX_LB_API_KEY;
    if (prevCodexBase !== undefined) process.env.CODEX_LB_BASE_URL = prevCodexBase; else delete process.env.CODEX_LB_BASE_URL;
    if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi; else delete process.env.OPENAI_API_KEY;
  }
});

test("browser_exec and browser_live Mini Code-Mode Harness run multi-step JS workflows on real Chrome with sticky session_id, leading developer item, and VERIFY_BEFORE_DONE + maxActions guards", { timeout: 45_000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ooda-browser-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const profileDir = path.join(dir, "chrome");
  const { executablePath, bundled } = findChrome();
  const chrome = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    timeout: 25_000,
    ...(executablePath ? { executablePath, args: ["--remote-debugging-port=0"] }
      : { args: ["--remote-debugging-port=0", ...(bundled ? ["--single-process", "--no-zygote"] : [])] }),
  });

  const appServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><head><title>Mini Harness Fixture</title></head><body>
      <h1>Order Calculator</h1>
      <input id="qty" aria-label="Quantity" />
      <button id="go" type="button" onclick="document.getElementById('total').textContent = String(Number(document.getElementById('qty').value) * 25)">Calculate</button>
      <output id="total">0</output>
    </body></html>`);
  }).listen(0, "127.0.0.1");
  await once(appServer, "listening");
  const appUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

  const [cdpPort] = (await readFile(path.join(profileDir, "DevToolsActivePort"), "utf8")).split("\n");
  const manager = new BrowserManager({
    mode: "attach",
    profiles: { main: { cdpPort: Number(cdpPort), userDataDir: profileDir } },
  }, path.join(dir, "browser.db"));
  const sessions = new BrowserExecSessionStore();
  const execDeps = { manager, config: resolveBrowserExecConfig(), sessions };

  t.after(async () => {
    await manager.dispose();
    await chrome.close().catch(() => undefined);
    appServer.close();
  });

  // 1. Test browser_exec directly: open -> snapshot -> fill by scoped ref -> click -> evaluate -> screenshot + persistent state
  const execTool = createBrowserExecTool(execDeps);
  const execCtx = makeCtx(dir, "s-exec-direct");
  const r1 = await execTool.execute({
    code: `
      await open(${JSON.stringify(appUrl)});
      const snap = await snapshot({ diff: false });
      const m = snap.snapshot.match(/\\[ref=(t[^\\]]+)\\]/);
      await fill("#qty", "4");
      await click("#go");
      const total = await evaluate(() => document.getElementById("total").textContent);
      state.savedTotal = total;
      const shot = await screenshot({ format: "jpeg", quality: 60 });
      return { total, hasRef: Boolean(m), frameId: shot.frameId };
    `,
  }, execCtx);
  assert.equal(r1.isError, undefined);
  assert.equal(r1.content.filter((c) => c.type === "image").length, 1);
  const p1 = JSON.parse((r1.content[0] as { text: string }).text);
  assert.equal(p1.ok, true);
  assert.equal(p1.result.total, "100");
  assert.equal(p1.result.hasRef, true);

  // Persistent JSON state survives across browser_exec calls!
  const r2 = await execTool.execute({ code: `return { fromState: state.savedTotal };` }, execCtx);
  const p2 = JSON.parse((r2.content[0] as { text: string }).text);
  assert.equal(p2.result.fromState, "100");

  // Workspace path containment: reject absolute paths and .. traversal (H2).
  const rEsc = await execTool.execute({ code: `await screenshot({ path: "../escape.png" });` }, execCtx);
  assert.equal(rEsc.isError, true);
  assert.equal(JSON.parse((rEsc.content[0] as { text: string }).text).code, "WORKSPACE_PATH_ESCAPE");

  const rAbs = await execTool.execute({ code: `await pdf("/tmp/escape.pdf");` }, execCtx);
  assert.equal(rAbs.isError, true);
  assert.equal(JSON.parse((rAbs.content[0] as { text: string }).text).code, "WORKSPACE_PATH_ESCAPE");

  // Non-serializable evaluate() result (BigInt) returns clean script error instead of crashing host (H1).
  const rBigInt = await execTool.execute({ code: `return await evaluate(() => 10n);` }, execCtx);
  assert.equal(rBigInt.isError, true);
  assert.equal(JSON.parse((rBigInt.content[0] as { text: string }).text).code, "NON_SERIALIZABLE_RESULT");

  // 2. Test browser_live Mini Code-Mode Harness end-to-end against mock OpenAI Responses SSE server
  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const receivedBodies: Array<Record<string, unknown>> = [];
  let turnNum = 0;

  const llmServer = http.createServer(async (req, res) => {
    receivedHeaders.push(req.headers);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    turnNum += 1;

    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sse = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (turnNum === 1) {
      // Turn 1: single batched exec script does navigate + fill + click + DOM verification
      sse({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "c_exec_1",
          name: "exec",
          arguments: JSON.stringify({
            code: `
              await navigate(${JSON.stringify(appUrl)});
              await fill("#qty", "12");
              await click("#go");
              const total = await text({ selector: "#total" });
              return { total: total.text.trim() };
            `,
          }),
        },
      });
      sse({ type: "response.completed", response: { id: "resp_b1", status: "completed" } });
    } else {
      sse({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "c_done_1",
          name: "done",
          arguments: JSON.stringify({ summary: "Calculated 12 * 25 = 300", verified_result: "300" }),
        },
      });
      sse({ type: "response.completed", response: { id: "resp_b2", status: "completed" } });
    }
    res.end();
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => llmServer.close(() => resolve())));
  const llmPort = (llmServer.address() as AddressInfo).port;

  const liveTool = createBrowserLiveTool({
    ...execDeps,
    liveConfig: resolveBrowserLiveConfig({
      live: {
        enabled: true,
        baseUrl: `http://127.0.0.1:${llmPort}`,
        apiKey: "sk-test-browser-live",
        model: "gpt-6.3-astra",
      },
    }),
  });

  const liveRes = await liveTool.execute(
    { goal: "Calculate quantity 12 on the order page", url: appUrl, includeFinalScreenshot: true },
    makeCtx(dir, "s-live-run"),
  );
  assert.equal(liveRes.isError, undefined);
  const livePayload = JSON.parse((liveRes.content[0] as { text: string }).text);
  assert.equal(livePayload.ok, true);
  assert.equal(livePayload.model, "gpt-6.3-astra");
  assert.equal(livePayload.verifiedResult, "300");
  assert.equal(livePayload.turns, 2);
  assert.equal(livePayload.actions, 3); // navigate + fill + click
  assert.equal(liveRes.content.filter((c) => c.type === "image").length, 1);

  // Wire contract verification: leading developer item, NO top-level instructions, sticky session_id, parallel_tool_calls: false
  assert.equal(receivedBodies.length, 2);
  assert.equal(receivedBodies[0]!.instructions, undefined);
  assert.equal((receivedBodies[0]!.input as Array<Record<string, unknown>>)[0]?.role, "developer");
  assert.equal(receivedBodies[0]!.parallel_tool_calls, false);
  assert.equal(receivedHeaders[0]!.session_id, receivedBodies[0]!.prompt_cache_key);
  assert.equal(receivedHeaders[1]!.session_id, receivedHeaders[0]!.session_id);

  // 3. Test VERIFY_BEFORE_DONE + maxActions guards
  const guardBodies: Array<Record<string, unknown>> = [];
  let guardTurn = 0;
  const guardServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    guardBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    guardTurn += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sse = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (guardTurn === 1) {
      sse({
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "g_exec_1", name: "exec", arguments: JSON.stringify({ code: `await navigate(${JSON.stringify(appUrl)}); return { ok: true };` }) },
      });
      sse({
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "g_done_1", name: "done", arguments: JSON.stringify({ summary: "Too early" }) },
      });
      sse({ type: "response.completed", response: { id: "g_1", status: "completed" } });
    } else {
      sse({
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "g_exec_2", name: "exec", arguments: JSON.stringify({ code: `await fill("#qty", "1"); await click("#go");` }) },
      });
      sse({ type: "response.completed", response: { id: "g_2", status: "completed" } });
    }
    res.end();
  });
  await new Promise<void>((resolve) => guardServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => guardServer.close(() => resolve())));
  const guardPort = (guardServer.address() as AddressInfo).port;

  const guardTool = createBrowserLiveTool({
    ...execDeps,
    liveConfig: resolveBrowserLiveConfig({
      live: {
        enabled: true,
        baseUrl: `http://127.0.0.1:${guardPort}`,
        apiKey: "sk-test-guard",
        maxActions: 2,
      },
    }),
  });
  const guardRes = await guardTool.execute({ goal: "Test guards" }, makeCtx(dir, "s-live-guards"));
  assert.equal(guardRes.isError, true);
  const guardPayload = JSON.parse((guardRes.content[0] as { text: string }).text);
  assert.equal(guardPayload.code, "LIVE_ACTION_LIMIT");

  const turn2Input = guardBodies[1]!.input as Array<Record<string, unknown>>;
  const rejectedDone = turn2Input.find((item) => item.type === "function_call_output" && item.call_id === "g_done_1");
  assert.ok(rejectedDone, "expected function_call_output for premature done()");
  assert.match(String(rejectedDone.output), /VERIFY_BEFORE_DONE/);

  // 4. Exhausted mutation budget still permits read-only verification exec() before done() (M2).
  let verifyTurn = 0;
  const verifyServer = http.createServer(async (req, res) => {
    for await (const _c of req) { /* drain */ }
    verifyTurn += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sse = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (verifyTurn === 1) {
      sse({
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "v_1", name: "exec", arguments: JSON.stringify({ code: `await navigate(${JSON.stringify(appUrl)}); await fill("#qty", "3"); await click("#go"); return { acted: true };` }) },
      });
      sse({ type: "response.completed", response: { id: "v_r1", status: "completed" } });
    } else if (verifyTurn === 2) {
      // Budget is now 3/3 (0 remaining), but read-only text() verification must still succeed!
      sse({
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "v_2", name: "exec", arguments: JSON.stringify({ code: `const t = await text({ selector: "#total" }); return { total: t.text.trim() };` }) },
      });
      sse({ type: "response.completed", response: { id: "v_r2", status: "completed" } });
    } else {
      sse({
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "v_3", name: "done", arguments: JSON.stringify({ summary: "Verified 75", verified_result: "75" }) },
      });
      sse({ type: "response.completed", response: { id: "v_r3", status: "completed" } });
    }
    res.end();
  });
  await new Promise<void>((resolve) => verifyServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => verifyServer.close(() => resolve())));
  const verifyPort = (verifyServer.address() as AddressInfo).port;
  const verifyTool = createBrowserLiveTool({
    ...execDeps,
    liveConfig: resolveBrowserLiveConfig({
      live: { enabled: true, baseUrl: `http://127.0.0.1:${verifyPort}`, apiKey: "sk-test-verify", maxActions: 3 },
    }),
  });
  const verifyRes = await verifyTool.execute({ goal: "Verify after exact action budget" }, makeCtx(dir, "s-live-verify"));
  assert.equal(verifyRes.isError, undefined);
  const verifyPayload = JSON.parse((verifyRes.content[0] as { text: string }).text);
  assert.equal(verifyPayload.ok, true);
  assert.equal(verifyPayload.actions, 3);
  assert.equal(verifyPayload.verifiedResult, "75");
});

test("createSseEventParser handles every byte-boundary split including split CRLF delimiters, multiline data, bare CR, and UTF-8", () => {
  const wire = [
    'event: response.output_text.delta\r\ndata: {"a":1}\r\n\r\n',
    'data: {"b":"line1"\r\ndata: ,"c":"x\ry"}\r\n\r\n',
    'data: {"emoji":"🚀"}\n\n',
    'data: [DONE]\r\n\r\n',
    'data: {"tail":true}',
  ].join("");
  const expected = [
    '{"a":1}',
    '{"b":"line1"\n,"c":"x\ry"}',
    '{"emoji":"🚀"}',
    "[DONE]",
    '{"tail":true}',
  ];

  // Exhaustive single-cut split at EVERY byte offset (including right between `\r\n\r` and `\n`, and inside UTF-8 bytes).
  const bytes = Buffer.from(wire, "utf8");
  for (let cut = 1; cut < bytes.length; cut++) {
    const events: string[] = [];
    const parser = createSseEventParser((d) => events.push(d));
    const decoder = new TextDecoder();
    parser.push(decoder.decode(bytes.subarray(0, cut), { stream: true }));
    parser.push(decoder.decode(bytes.subarray(cut), { stream: true }));
    const tail = decoder.decode();
    if (tail) parser.push(tail);
    parser.finish();
    assert.deepEqual(events, expected, `mismatch when split at byte offset ${cut}`);
  }

  // 1-byte fragmentation across the entire stream.
  const byteEvents: string[] = [];
  const byteParser = createSseEventParser((d) => byteEvents.push(d));
  const byteDecoder = new TextDecoder();
  for (let i = 0; i < bytes.length; i++) {
    byteParser.push(byteDecoder.decode(bytes.subarray(i, i + 1), { stream: true }));
  }
  const finalTail = byteDecoder.decode();
  if (finalTail) byteParser.push(finalTail);
  byteParser.finish();
  assert.deepEqual(byteEvents, expected);
});

test("BrowserManager prepares SQLite statements once per connection and preserves durable ended-owner fencing", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ooda-browser-stmts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "browser.db");
  const manager = new BrowserManager({ mode: "attach", profiles: { main: { cdpPort: 19999 } } }, dbPath);
  t.after(() => manager.dispose());

  // Trigger DB init + 4 cached prepares, then spy on stateDb.prepare to verify 0 subsequent prepares.
  await manager.endSession("sess-ended-1");
  const rawDb = (manager as unknown as { stateDb: { prepare: (...args: unknown[]) => unknown } }).stateDb;
  let extraPrepares = 0;
  const origPrepare = rawDb.prepare.bind(rawDb);
  rawDb.prepare = (...args: unknown[]) => {
    extraPrepares++;
    return origPrepare(...args);
  };
  for (let i = 0; i < 20; i++) {
    await manager.endSession(`sess-ended-${i + 2}`);
  }
  assert.equal(extraPrepares, 0, "subsequent endSession calls must reuse cached prepared statements");

  // Second manager opening the same DB observes durable tombstones immediately.
  const manager2 = new BrowserManager({ mode: "attach", profiles: { main: { cdpPort: 19999 } } }, dbPath);
  t.after(() => manager2.dispose());
  await assert.rejects(
    manager2.open("sess-ended-1", "about:blank"),
    /Browser session already ended: sess-ended-1/,
  );
});
