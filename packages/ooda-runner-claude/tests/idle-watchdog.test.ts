import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { OodaRunner } from "@unblocklabs/ooda-sdk";
import claudePlugin from "../src/index.ts";

/** Run one turn against a mock Claude CLI whose reply to the prompt is `onPrompt` (JS with `send` and `sleep`). */
async function runTurn(t: TestContext, onPrompt: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ooda-claude-idle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = path.join(dir, "mock-claude.mjs");
  await writeFile(script, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (msg) => console.log(JSON.stringify(msg));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const toolUse = (id, parent = null) => ({ type: "assistant", parent_tool_use_id: parent,
  message: { content: [{ type: "tool_use", id, name: "Task", input: {} }] } });
const messageStart = (parent = null) => ({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start" } });
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id } });
  else if (msg.type === "user") { ${onPrompt} }
}
`, "utf8");
  await chmod(script, 0o755);
  let runner: OodaRunner | undefined;
  await claudePlugin.register({
    host: {
      sdkApiVersion: 1, sdkMinorVersion: 6, agentId: "test", workspace: dir, stateDir: dir, configPath: path.join(dir, "ooda.json"),
      pluginConfig: { command: script, idleTimeoutSec: 0.3 },
      defaults: { autoApproveRunnerPrompts: true, claudeIdleTimeoutSec: 0, thinkingLevel: "off" },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      listTools: () => [], executeTool: async () => ({ content: [] }),
    } as never,
    registerRunner(r: OodaRunner) { runner = r; },
    registerTool() {}, registerService() {}, registerMedium() {}, registerWakeContributor() {}, registerObservationSink() {},
  } as never);
  assert.ok(runner);
  t.after(() => runner?.dispose());
  return await runner.runTurn({
    runId: "r1", sessionId: "s1", sessionKey: "s1", lane: "cli", principal: { medium: "cli", chatType: "internal" },
    prompt: "go", systemPrompt: "", contextStrategy: "situated", wakeContextBlocks: [], recentEvents: [],
  }) as Awaited<ReturnType<OodaRunner["runTurn"]>> & { idleTimedOut?: true };
}

test("an orphaned top-level tool_use self-heals on the next top-level message_start, so the idle timeout still fires",
  { timeout: 10_000 }, async (t) => {
    // t1 never gets a tool_result; the model moves on, then the stream stalls.
    const res = await runTurn(t, "send(toolUse('t1')); send(messageStart());");
    assert.equal(res.idleTimedOut, true);
    assert.equal(res.failure?.code, "idle_timeout");
  });

test("a subagent message_start does not clear the outer agent's active tool", { timeout: 10_000 }, async (t) => {
  // The outer Task tool stays active through a quiet subagent longer than the idle window.
  const res = await runTurn(t, `send(toolUse('task1')); send(messageStart('task1')); await sleep(900);
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "task1", content: "ok" }] } });
    send({ type: "result", subtype: "success", result: "done" });`);
  assert.equal(res.idleTimedOut, undefined);
  assert.equal(res.text, "done");
});

test("a finished subagent's orphaned child tools no longer pause the idle watchdog", { timeout: 10_000 }, async (t) => {
  // c1 (inside task1) and its nested c2 never get a tool_result; task1's result must end them too.
  const res = await runTurn(t, `send(toolUse('task1')); send(toolUse('c1', 'task1')); send(toolUse('c2', 'c1'));
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "task1", content: "ok" }] } });`);
  assert.equal(res.idleTimedOut, true);
  assert.equal(res.failure?.code, "idle_timeout");
});
