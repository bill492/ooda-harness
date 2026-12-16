import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolCallContext } from "@unblocklabs/ooda-sdk";
import { resolveLiveConfig, resolveMacosConfig, resolveVncConfig } from "../src/config.ts";
import { DesktopLease } from "../src/desktop-lease.ts";
import {
  FrameStore,
  SessionFrameRegistry,
  type CaptureOptions,
  type CapturedScreen,
  type ClickOptions,
  type DragOptions,
  type MacDriver,
  type ScrollOptions,
  type Transport,
  type UiReadout,
  type WindowFocusOptions,
} from "../src/driver.ts";
import { AdaptiveFramePump } from "../src/live-capture.ts";
import { createMacosLiveTool, resolveLiveEndpoint } from "../src/live.ts";

function makeJpeg(width: number, height: number, seed = 0): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, seed & 0xff,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

function makeCtx(sessionId = "live-s1"): ToolCallContext {
  return {
    agentId: "agent",
    sessionId,
    sessionKey: sessionId,
    conversationId: "conv",
    runId: "run",
    lane: "cli",
    principal: { medium: "cli", chatType: "internal" },
    workspace: "/tmp",
    signal: new AbortController().signal,
  };
}

class LiveFakeDriver implements MacDriver {
  calls: Array<{ method: string; args: unknown }> = [];
  frameSeed = 1;
  captureDelayMs = 0;
  mutateChangesFrame = true;
  appsData: unknown = {
    apps: [
      { name: "Calculator", bundle_id: "com.apple.calculator", pid: 501, is_active: true },
      { name: "Google Chrome", bundle_id: "com.google.Chrome", pid: 502, is_active: false },
    ],
  };
  windowsByApp = new Map<string, unknown>([
    ["Calculator", {
      target_application_info: { name: "Calculator", pid: 501 },
      windows: [{ window_id: 701, title: "Calculator", is_key: true, is_on_screen: true, bounds: { x: 100, y: 100, width: 200, height: 400 } }],
    }],
    ["Google Chrome", {
      target_application_info: { name: "Google Chrome", pid: 502 },
      windows: [{ window_id: 702, title: "Secret", is_key: false, is_on_screen: true, bounds: { x: 0, y: 0, width: 800, height: 600 } }],
    }],
  ]);
  uiReadout: UiReadout = {
    app: "Calculator",
    windowId: 701,
    elements: [
      { id: "elem_1", role: "button", label: "7", actionable: true, bounds: { x: 120, y: 200, width: 40, height: 40 }, center: [140, 220] },
    ],
    totalElements: 1,
  };

  async captureFrame(opts: CaptureOptions): Promise<CapturedScreen> {
    this.calls.push({ method: "captureFrame", args: opts });
    if (this.captureDelayMs > 0) await delay(this.captureDelayMs);
    const isVnc = opts.via === "vnc";
    return {
      frame: {
        frameId: "",
        mode: isVnc ? "screen" : (opts.mode ?? "frontmost"),
        app: isVnc ? undefined : "Calculator",
        pid: isVnc ? undefined : 501,
        windowId: isVnc ? undefined : 701,
        logicalBounds: isVnc ? { x: 0, y: 0, width: 1440, height: 900 } : { x: 100, y: 100, width: 200, height: 400 },
        imageWidth: isVnc ? 1440 : 200,
        imageHeight: isVnc ? 900 : 400,
        capturedAt: Date.now(),
        composited: true,
        source: isVnc ? "vnc" : "peekaboo",
      },
      bytes: makeJpeg(isVnc ? 1440 : 200, isVnc ? 900 : 400, this.frameSeed),
      mimeType: "image/jpeg",
    };
  }
  async clickGlobal(opts: ClickOptions) {
    this.calls.push({ method: "clickGlobal", args: opts });
    if (this.mutateChangesFrame) this.frameSeed += 1;
    return { ok: true };
  }
  async dragGlobal(opts: DragOptions) { this.calls.push({ method: "dragGlobal", args: opts }); return { ok: true }; }
  async scrollGlobal(opts: ScrollOptions) { this.calls.push({ method: "scrollGlobal", args: opts }); return { ok: true }; }
  async pressKeys(keys: string[], opts?: { delayMs?: number; holdMs?: number; via?: Transport }) {
    this.calls.push({ method: "pressKeys", args: { keys, opts } });
    if (this.mutateChangesFrame) this.frameSeed += 1;
    return { ok: true };
  }
  async typeText(text: string, _s?: AbortSignal, opts?: { via?: Transport }) {
    this.calls.push({ method: "typeText", args: { text, opts } });
    if (this.mutateChangesFrame) this.frameSeed += 1;
    return { ok: true };
  }
  async pasteText(text: string, _s?: AbortSignal, opts?: { via?: Transport }) {
    this.calls.push({ method: "pasteText", args: { text, opts } });
    if (this.mutateChangesFrame) this.frameSeed += 1;
    return { ok: true };
  }
  async appFocus(app: string) { this.calls.push({ method: "appFocus", args: app }); return { ok: true }; }
  async windowFocus(opts: WindowFocusOptions) { this.calls.push({ method: "windowFocus", args: opts }); return { ok: true }; }
  async appLaunch(opts: { app: string; openPaths?: string[]; newInstance?: boolean }) {
    this.calls.push({ method: "appLaunch", args: opts });
    return { ok: true };
  }
  async appQuit() { return { ok: true }; }
  async listApps() { return this.appsData; }
  async listWindows(target: { app?: string; pid?: number }) {
    const app = target.app ?? (target.pid === 501 ? "Calculator" : target.pid === 502 ? "Google Chrome" : undefined);
    return (app && this.windowsByApp.get(app)) ?? { windows: [] };
  }
  async listDialog() { return null; }
  async readUi() { return this.uiReadout; }
}

/** Minimal RFC 6455 loopback WebSocket test server (zero external deps) for real wire-level Gemini Live testing. */
async function startLoopbackWsServer(onMessage: (msg: Record<string, unknown>, send: (obj: Record<string, unknown>) => void) => void) {
  const sendFrame = (socket: Socket, text: string) => {
    const payload = Buffer.from(text, "utf8");
    const header = payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
    socket.write(Buffer.concat([header, payload]));
  };
  const server = http.createServer();
  const sockets = new Set<Socket>();
  server.on("upgrade", (req, socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const key = req.headers["sec-websocket-key"] ?? "";
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : undefined;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        buf = buf.subarray(offset + maskLen + len);
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i % 4]!;
        }
        if (opcode === 0x08) { socket.end(); return; }
        if (opcode === 0x01) {
          const parsed = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
          onMessage(parsed, (obj) => sendFrame(socket, JSON.stringify(obj)));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/ws`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("Track 3: OODA Skydive Mode (AdaptiveFramePump + Gemini Live WS + OpenAI Responses SSE)", () => {
  it("AdaptiveFramePump deduplicates identical frames, serializes concurrent captures, triggers onFrameLimit, and supports bypassCap", async () => {
    const driver = new LiveFakeDriver();
    driver.captureDelayMs = 15;
    const config = resolveMacosConfig({ live: { enabled: true, activeIntervalMs: 0, maxFramesSent: 2 } });
    const frames = new FrameStore(16);
    const ac = new AbortController();
    const sent: number[] = [];
    let limitHits = 0;

    const pump = new AdaptiveFramePump({
      driver,
      config,
      liveConfig: config.live,
      frames,
      captureOpts: { mode: "frontmost" },
      signal: ac.signal,
      onFrame: (ev) => { sent.push(ev.seq); },
      onFrameLimit: () => { limitHits += 1; },
    });

    // Three concurrent captureNow() calls must serialize cleanly: 1st sends, 2nd & 3rd deduplicate!
    const [a, b, c] = await Promise.all([
      pump.captureNow({ force: false }),
      pump.captureNow({ force: false }),
      pump.captureNow({ force: false }),
    ]);
    assert.ok(a?.changed);
    assert.equal(b, undefined);
    assert.equal(c, undefined);
    assert.equal(pump.stats().framesSkippedDuplicate, 2);
    // Skipped duplicates must NOT advance the FrameStore.
    assert.equal(frames.latest()?.frameId, "f1");

    // Change screen bytes -> hits maxFramesSent=2 and triggers onFrameLimit!
    driver.frameSeed = 2;
    const second = await pump.captureNow({ force: false });
    assert.ok(second?.changed);
    assert.equal(limitHits, 1);
    assert.equal(pump.stats().frameLimitReached, true);

    // bypassCap still allows a final diagnostic capture after hitting maxFramesSent.
    driver.frameSeed = 3;
    const finalCap = await pump.captureNow({ force: true, bypassCap: true });
    assert.ok(finalCap);
    assert.deepEqual(sent, [1, 2]);
    await pump.stop();
  });

  it("runGeminiLivePilot streams silent video, maps normalized 0..1000 coords, syncs post-action frames before toolResponse, and blocks blind clicks on SecurityAgent", async (t) => {
    const seenVideoFrames: number[] = [];
    let sawRealtimeText = false;
    const seenToolResponses: Array<Record<string, unknown>> = [];
    const videoCountAtToolResponse: number[] = [];
    let setupModel = "";
    let hasNonBlocking = false;
    let hasFrameIdParam = false;
    const driver = new LiveFakeDriver();

    const wsServer = await startLoopbackWsServer((msg, send) => {
      if ("setup" in msg) {
        const setup = msg.setup as Record<string, unknown>;
        setupModel = String(setup.model);
        const tools = setup.tools as Array<{ functionDeclarations: Array<{ behavior?: string; parameters?: { properties?: Record<string, unknown> } }> }>;
        hasNonBlocking = tools[0]!.functionDeclarations.every((d) => d.behavior === "NON_BLOCKING");
        hasFrameIdParam = tools[0]!.functionDeclarations.some((d) => Boolean(d.parameters?.properties && "frame_id" in d.parameters.properties));
        send({ setupComplete: {} });
        return;
      }
      if ("realtimeInput" in msg) {
        const ri = msg.realtimeInput as Record<string, unknown>;
        if ("video" in ri) seenVideoFrames.push(1);
        if ("text" in ri) sawRealtimeText = true;
        return;
      }
      if ("clientContent" in msg) {
        // Surprise SecurityAgent steals focus BEFORE click executes -> must refuse with PROTECTED_AUTH!
        driver.appsData = { apps: [{ name: "SecurityAgent", bundle_id: "com.apple.SecurityAgent", pid: 999, is_active: true }] };
        send({
          serverContent: { outputTranscription: { text: "Clicking 7 now." } },
          toolCall: {
            functionCalls: [{ id: "tc-1", name: "click", args: { x: 500, y: 500 } }],
          },
        });
        return;
      }
      if ("toolResponse" in msg) {
        seenToolResponses.push(msg.toolResponse as Record<string, unknown>);
        videoCountAtToolResponse.push(seenVideoFrames.length);
        if (seenToolResponses.length === 1) {
          // Prompt dismissed; test missing label hint + normalized-1000 click (500, 500 -> center of 400x300 at 100,100 = 300,250) + premature done!
          driver.appsData = { apps: [{ name: "Calculator", bundle_id: "com.apple.calculator", pid: 501, is_active: true }] };
          driver.frameSeed = 2;
          send({
            toolCall: {
              functionCalls: [
                { id: "tc-2r", name: "read_ui", args: {} },
                { id: "tc-2a", name: "click_element", args: { query: "plus" } },
                { id: "tc-2b", name: "click", args: { x: 500, y: 500 } },
                { id: "tc-3", name: "done", args: { summary: "Unverified premature done" } },
              ],
            },
          });
        } else if (seenToolResponses.length === 2) {
          // On the NEXT turn after inspecting the post-action frame, done succeeds cleanly!
          send({
            toolCall: {
              functionCalls: [{ id: "tc-4", name: "done", args: { summary: "Clicked center", verified_result: "7" } }],
            },
          });
        }
      }
    });
    t.after(() => wsServer.close());

    const lease = new DesktopLease();
    t.after(() => lease.dispose());
    const config = resolveMacosConfig({
      vnc: resolveVncConfig({ enabled: true }),
      live: {
        enabled: true,
        provider: "gemini-live",
        baseUrl: wsServer.url,
        apiKey: "AQ.test-gemini-key",
        activeIntervalMs: 0,
        postActionFrameDelayMs: 0,
      },
    });
    const registry = new SessionFrameRegistry(16);
    const tool = createMacosLiveTool({ driver, config, getFrames: (id) => registry.forSession(id), getLease: () => lease });

    const res = await tool.execute({ goal: "Click 7 on Calculator" }, makeCtx());
    assert.equal(res.isError, undefined);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    const payload = JSON.parse(text.slice(text.indexOf("{")));

    assert.equal(payload.ok, true);
    assert.equal(payload.provider, "gemini-live");
    assert.equal(setupModel, "models/gemini-4-live");
    assert.equal(hasNonBlocking, true);
    assert.equal(hasFrameIdParam, false);
    assert.equal(sawRealtimeText, false);
    assert.equal(payload.verifiedResult, "7");
    // First click was blocked by PROTECTED_AUTH; missing click_element hints available labels; normalized (500,500) maps to center (300,250)!
    assert.equal(payload.receipts[0].ok, false);
    assert.match(payload.receipts[0].error, /Protected macOS auth prompt/);
    // read_ui in gemini-live projects element centers into normalized 0..1000 coordinates ((140-100)/200=200, (220-100)/400=300) and strips global bounds.
    const readUiDetail = payload.receipts[1].detail as { ui: { coordSpace: string; elements: Array<{ center?: number[]; bounds?: unknown }> } };
    assert.equal(readUiDetail.ui.coordSpace, "normalized-1000");
    assert.deepEqual(readUiDetail.ui.elements[0]?.center, [200, 300]);
    assert.equal(readUiDetail.ui.elements[0]?.bounds, undefined);
    assert.equal(payload.receipts[2].ok, false);
    assert.match(payload.receipts[2].error, /Available actionable labels: 7/);
    assert.equal(driver.calls.filter((c) => c.method === "clickGlobal").length, 1);
    const clickArgs = driver.calls.find((c) => c.method === "clickGlobal")?.args as { x: number; y: number };
    assert.equal(clickArgs.x, 200);
    assert.equal(clickArgs.y, 300);
    // Post-action video frame MUST arrive BEFORE the 2nd toolResponse is sent!
    assert.ok(videoCountAtToolResponse[1]! > videoCountAtToolResponse[0]!);
    assert.equal(res.content.filter((c) => c.type === "image").length, 1);
    // Final frame MUST be registered in the outer session's FrameStore so subsequent outer calls can click it!
    assert.equal(registry.forSession("live-s1").get(payload.finalFrame.frameId)?.frameId, payload.finalFrame.frameId);
  });

  it("runOpenAiResponsesLivePilot executes ALL queued slow tool calls in one SSE turn without dropping trailing calls", async (t) => {
    let turnNum = 0;
    const server = http.createServer(async (_req, res) => {
      turnNum += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sse = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (turnNum === 1) {
        // Stream 3 clicks back-to-back and immediately end SSE while click 1 is still running (30ms each).
        sse({ type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "c1", name: "click", arguments: JSON.stringify({ x: 10, y: 10 }) } });
        sse({ type: "response.output_item.done", item: { type: "function_call", id: "fc_2", call_id: "c2", name: "click", arguments: JSON.stringify({ x: 20, y: 20 }) } });
        sse({ type: "response.output_item.done", item: { type: "function_call", id: "fc_3", call_id: "c3", name: "click", arguments: JSON.stringify({ x: 30, y: 30 }) } });
        sse({ type: "response.completed", response: { id: "resp_slow_1", status: "completed" } });
      } else {
        sse({ type: "response.output_item.done", item: { type: "function_call", id: "fc_4", call_id: "c4", name: "done", arguments: JSON.stringify({ summary: "All 3 slow clicks finished" }) } });
        sse({ type: "response.completed", response: { id: "resp_slow_2", status: "completed" } });
      }
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const driver = new LiveFakeDriver();
    const origClick = driver.clickGlobal.bind(driver);
    driver.clickGlobal = async (opts) => {
      await delay(30);
      return origClick(opts);
    };
    const lease = new DesktopLease();
    t.after(() => lease.dispose());
    const config = resolveMacosConfig({
      live: {
        enabled: true,
        provider: "openai-responses",
        pilotMode: "visual",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "sk-test",
        postActionFrameDelayMs: 0,
      },
    });
    const registry = new SessionFrameRegistry(16);
    const tool = createMacosLiveTool({ driver, config, getFrames: (id) => registry.forSession(id), getLease: () => lease });
    const res = await tool.execute({ goal: "Click 3 slow targets" }, makeCtx("live-slow"));
    assert.equal(res.isError, undefined);
    assert.equal(driver.calls.filter((c) => c.method === "clickGlobal").length, 3);
  });

  it("runOpenAiResponsesLivePilot handles CRLF SSE, prunes images, enforces deniedApps, and clamps operator maxActions cleanly without unhandledRejection", async (t) => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    let turnNum = 0;

    const server = http.createServer(async (req, res) => {
      assert.equal(req.url, "/responses");
      assert.equal(req.headers.authorization, "Bearer test-codex-key");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      turnNum += 1;

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // Use CRLF framing to verify CRLF normalization!
      const sse = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\r\n\r\n`);
      if (turnNum === 1) {
        sse({ type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", encrypted_content: "enc" } });
        sse({
          type: "response.output_item.done",
          item: { type: "function_call", call_id: "c1", name: "focus_window", arguments: JSON.stringify({ window_id: 702 }) },
        });
        sse({
          type: "response.output_item.done",
          item: { type: "function_call", call_id: "c2", name: "click_batch", arguments: JSON.stringify({ points: [{ x: 50, y: 60 }, { x: 70, y: 80 }] }) },
        });
        sse({ type: "response.completed", response: { id: "resp_1", status: "completed" } });
      } else if (turnNum === 2) {
        // Attempt a second mutating action — must stop cleanly with LIVE_ACTION_LIMIT (maxActions=1 ceiling, ignoring caller maxActions=0!).
        sse({
          type: "response.output_item.done",
          item: { type: "function_call", call_id: "c3", name: "click", arguments: JSON.stringify({ x: 50, y: 60 }) },
        });
        sse({ type: "response.completed", response: { id: "resp_2", status: "completed" } });
      }
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const driver = new LiveFakeDriver();
    const lease = new DesktopLease();
    t.after(() => lease.dispose());
    const config = resolveMacosConfig({
      deniedApps: ["Google Chrome"],
      vnc: resolveVncConfig({ enabled: true }),
      live: {
        enabled: true,
        provider: "openai-responses",
        pilotMode: "visual",
        model: "gpt-6.1-terra",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "test-codex-key",
        postActionFrameDelayMs: 0,
        maxContextImages: 1,
        maxActions: 1,
      },
    });
    const registry = new SessionFrameRegistry(16);
    const tool = createMacosLiveTool({ driver, config, getFrames: (id) => registry.forSession(id), getLease: () => lease });

    // Caller tries to lift maxActions ceiling with 0 -> operator cap (1) MUST still hold!
    const res = await tool.execute({ goal: "Click buttons", maxActions: 0 }, makeCtx("live-s2"));
    assert.equal(res.isError, true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    const payload = JSON.parse(text.slice(text.indexOf("{")));

    assert.equal(payload.ok, false);
    assert.equal(payload.code, "LIVE_ACTION_LIMIT");
    assert.equal(driver.calls.filter((c) => c.method === "clickGlobal").length, 2); // Only click_batch ran
    assert.equal(driver.calls.filter((c) => c.method === "windowFocus").length, 0); // Denied Chrome blocked
    assert.equal(res.content.filter((c) => c.type === "image").length, 1); // Final screenshot preserved!

    // Leading developer item (not top-level instructions) matches pi-ai #12273 prefix-caching invariant!
    assert.equal(receivedBodies[0]!.instructions, undefined);
    const turn1Input = receivedBodies[0]!.input as Array<Record<string, unknown>>;
    assert.equal(turn1Input[0]?.role, "developer");
    assert.match(String(turn1Input[0]?.content ?? ""), /GOAL: Click buttons/);

    // Sliding image pruning kept maxContextImages=1 and preserved reasoning item in Turn 2.
    const turn2Input = receivedBodies[1]!.input as Array<Record<string, unknown>>;
    assert.equal(receivedBodies[1]!.instructions, undefined);
    assert.equal(turn2Input[0]?.role, "developer");
    const imgCount = turn2Input.reduce((n, item) => n + (Array.isArray(item.content) ? item.content.filter((p: Record<string, unknown>) => p.type === "input_image").length : 0), 0);
    assert.equal(imgCount, 1);
    assert.ok(turn2Input.some((item) => item.type === "reasoning" && item.encrypted_content === "enc"));
  });

  it("isolates cross-vendor credentials on provider override and preserves final screenshot on timeout", async (t) => {
    // OpenAI-configured live config overridden to gemini-live must NEVER leak the OpenAI key or baseUrl!
    const openaiCfg = resolveLiveConfig({
      enabled: true,
      provider: "openai-responses",
      apiKey: "sk-openai-secret",
      baseUrl: "https://codex.unblocklabs.ai/backend-api/codex",
      model: "gpt-6.1-terra",
    });
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevCodex = process.env.CODEX_LB_API_KEY;
    delete process.env.GEMINI_API_KEY;
    process.env.CODEX_LB_API_KEY = "lb-secret";
    try {
      assert.throws(
        () => resolveLiveEndpoint(openaiCfg, { provider: "gemini-live" }),
        /Missing API key for live provider "gemini-live"/,
      );
      // Explicit apiKeyEnv: "CODEX_LB_API_KEY" MUST route to codex-lb, not api.openai.com!
      const lbEp = resolveLiveEndpoint(resolveLiveConfig({ enabled: true, provider: "openai-responses", apiKeyEnv: "CODEX_LB_API_KEY" }));
      assert.match(lbEp.baseUrl, /codex\.unblocklabs\.ai|127\.0\.0\.1/);
      // provider: "auto" with literal sk-... key must route to openai-responses, NOT gemini-live!
      const autoSk = resolveLiveEndpoint(resolveLiveConfig({ enabled: true, provider: "auto", apiKey: "sk-literal-openai" }));
      assert.equal(autoSk.provider, "openai-responses");

      process.env.GEMINI_API_KEY = "AIza-test-gemini";
      const ep = resolveLiveEndpoint(openaiCfg, { provider: "gemini-live" });
      assert.equal(ep.apiKey, "AIza-test-gemini");
      assert.equal(ep.model, "gemini-4-live");
      assert.match(ep.baseUrl, /^wss:\/\/generativelanguage\.googleapis\.com/);
    } finally {
      if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
      else delete process.env.GEMINI_API_KEY;
      if (prevCodex !== undefined) process.env.CODEX_LB_API_KEY = prevCodex;
      else delete process.env.CODEX_LB_API_KEY;
    }

    // Timeout preserves pump stats and finalScreen.
    const stallServer = http.createServer((_req, _res) => { /* intentionally stall until client aborts */ });
    await new Promise<void>((resolve) => stallServer.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => stallServer.close(() => resolve())));
    const port = (stallServer.address() as AddressInfo).port;

    const driver = new LiveFakeDriver();
    const lease = new DesktopLease();
    t.after(() => lease.dispose());
    const config = resolveMacosConfig({
      live: {
        enabled: true,
        provider: "openai-responses",
        pilotMode: "visual",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "sk-test",
        maxDurationMs: 120,
      },
    });
    const registry = new SessionFrameRegistry(16);
    const tool = createMacosLiveTool({ driver, config, getFrames: (id) => registry.forSession(id), getLease: () => lease });

    const res = await tool.execute({ goal: "Test timeout" }, makeCtx("live-timeout"));
    assert.equal(res.isError, true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    const payload = JSON.parse(text.slice(text.indexOf("{")));
    assert.equal(payload.code, "LIVE_TIMEOUT");
    assert.equal(payload.frames.framesSent, 1);
    assert.equal(res.content.filter((c) => c.type === "image").length, 1);
  });

  it("runCodeModeMiniHarness (default pilotMode='code') sends session_id + leading developer item, executes JS via exec(), and returns verified result + final screenshot", async (t) => {
    const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const receivedBodies: Array<Record<string, unknown>> = [];
    let turnNum = 0;

    const server = http.createServer(async (req, res) => {
      receivedHeaders.push(req.headers);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      turnNum += 1;

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sse = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (turnNum === 1) {
        sse({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "c_exec_1",
            name: "exec",
            arguments: JSON.stringify({ code: `await launch("Calculator"); const ui = await readUi(); return { count: ui.returnedElements };` }),
          },
        });
        sse({ type: "response.completed", response: { id: "resp_code_1", status: "completed" } });
      } else {
        sse({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "c_done_1",
            name: "done",
            arguments: JSON.stringify({ summary: "Launched and read Calculator", verified_result: "700" }),
          },
        });
        sse({ type: "response.completed", response: { id: "resp_code_2", status: "completed" } });
      }
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const driver = new LiveFakeDriver();
    const lease = new DesktopLease();
    t.after(() => lease.dispose());
    const config = resolveMacosConfig({
      postActionSettleMs: 0,
      live: {
        enabled: true,
        provider: "openai-responses",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "sk-test-code",
      },
    });
    const registry = new SessionFrameRegistry(16);
    const tool = createMacosLiveTool({ driver, config, getFrames: (id) => registry.forSession(id), getLease: () => lease });

    const res = await tool.execute({ goal: "Compute 700 in Calculator" }, makeCtx("live-code"));
    assert.equal(res.isError, undefined);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    const payload = JSON.parse(text.slice(text.indexOf("{")));

    assert.equal(payload.ok, true);
    assert.equal(payload.model, "gpt-6.3-astra");
    assert.equal(payload.verifiedResult, "700");
    assert.equal(receivedBodies.length, 2);
    assert.equal(receivedBodies[0]!.instructions, undefined);
    assert.equal((receivedBodies[0]!.input as Array<Record<string, unknown>>)[0]?.role, "developer");
    // Sticky session_id header MUST match prompt_cache_key across turns for codex-lb account affinity!
    assert.equal(receivedHeaders[0]!.session_id, receivedBodies[0]!.prompt_cache_key);
    assert.equal(receivedHeaders[1]!.session_id, receivedHeaders[0]!.session_id);
    assert.equal(receivedBodies[0]!.parallel_tool_calls, false);
    // Final post-exec screenshot MUST be attached & recorded into outer session FrameStore!
    assert.equal(res.content.filter((c) => c.type === "image").length, 1);
    assert.equal(registry.forSession("live-code").get(payload.finalFrame.frameId)?.frameId, payload.finalFrame.frameId);
  });

  it("runCodeModeMiniHarness rejects same-turn exec+done with VERIFY_BEFORE_DONE and enforces maxActions inside exec()", async (t) => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    let turnNum = 0;

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      turnNum += 1;

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sse = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (turnNum === 1) {
        // Model illegally emits exec + done in the same turn
        sse({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "c_exec_same",
            name: "exec",
            arguments: JSON.stringify({ code: `await launch("Calculator"); return { ok: true };` }),
          },
        });
        sse({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "c_done_same",
            name: "done",
            arguments: JSON.stringify({ summary: "Premature done" }),
          },
        });
        sse({ type: "response.completed", response: { id: "resp_same_1", status: "completed" } });
      } else if (turnNum === 2) {
        // Turn 2: model attempts 3 mutating actions when remaining budget is only 1 (maxActions=2, 1 used in turn 1)
        sse({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "c_exec_over",
            name: "exec",
            arguments: JSON.stringify({ code: `await launch("Calculator"); await launch("TextEdit"); await launch("Notes");` }),
          },
        });
        sse({ type: "response.completed", response: { id: "resp_same_2", status: "completed" } });
      } else {
        sse({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "c_done_final",
            name: "done",
            arguments: JSON.stringify({ summary: "Done after verification" }),
          },
        });
        sse({ type: "response.completed", response: { id: "resp_same_3", status: "completed" } });
      }
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const driver = new LiveFakeDriver();
    const lease = new DesktopLease();
    t.after(() => lease.dispose());
    const config = resolveMacosConfig({
      postActionSettleMs: 0,
      live: {
        enabled: true,
        provider: "openai-responses",
        pilotMode: "code",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "sk-test-guard",
        maxActions: 2,
      },
    });
    const registry = new SessionFrameRegistry(16);
    const tool = createMacosLiveTool({ driver, config, getFrames: (id) => registry.forSession(id), getLease: () => lease });

    const res = await tool.execute({ goal: "Test guards" }, makeCtx("live-code-guards"));
    assert.equal(res.isError, true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    const payload = JSON.parse(text.slice(text.indexOf("{")));
    assert.equal(payload.code, "LIVE_ACTION_LIMIT");

    // Verify turn 2 received VERIFY_BEFORE_DONE for the premature same-turn done() call!
    assert.equal(receivedBodies.length, 2);
    const turn2Input = receivedBodies[1]!.input as Array<Record<string, unknown>>;
    const doneOutput = turn2Input.find((item) => item.type === "function_call_output" && item.call_id === "c_done_same");
    assert.ok(doneOutput, "expected function_call_output for premature done()");
    assert.match(String(doneOutput.output), /VERIFY_BEFORE_DONE/);
  });

  it("resolveLiveEndpoint prefers openai-responses for provider='auto' + pilotMode='code' even when GEMINI_API_KEY is also set", () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevCodex = process.env.CODEX_LB_API_KEY;
    process.env.GEMINI_API_KEY = "AIza-gemini-present";
    process.env.CODEX_LB_API_KEY = "sk-codex-lb-present";
    try {
      const autoCodeCfg = resolveLiveConfig({ enabled: true, provider: "auto", pilotMode: "code" });
      const ep = resolveLiveEndpoint(autoCodeCfg);
      assert.equal(ep.provider, "openai-responses");
      assert.equal(ep.apiKey, "sk-codex-lb-present");
      assert.equal(ep.model, "gpt-6.3-astra");

      // And visual mode with auto still routes to gemini-live when GEMINI_API_KEY is set
      const autoVisualCfg = resolveLiveConfig({ enabled: true, provider: "auto", pilotMode: "visual" });
      const epVisual = resolveLiveEndpoint(autoVisualCfg);
      assert.equal(epVisual.provider, "gemini-live");
      assert.equal(epVisual.apiKey, "AIza-gemini-present");
    } finally {
      if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
      else delete process.env.GEMINI_API_KEY;
      if (prevCodex !== undefined) process.env.CODEX_LB_API_KEY = prevCodex;
      else delete process.env.CODEX_LB_API_KEY;
    }
  });
});
