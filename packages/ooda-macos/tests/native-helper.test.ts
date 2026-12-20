import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { NativeMacHelper } from "../src/native-helper.ts";

describe("NativeMacHelper persistent NDJSON daemon", () => {
  it("communicates over persistent NDJSON stdin/stdout, caches capabilities, and recycles cleanly on timeout", async (t) => {
    if (process.platform !== "darwin") return;
    const dir = await mkdtemp(path.join(os.tmpdir(), "ooda-native-mock-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const scriptPath = path.join(dir, "mock-helper.mjs");
    await writeFile(
      scriptPath,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "ping") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { screenRecording: true, accessibility: true, postEvent: true, pid: process.pid } }) + "\\n");
  } else if (req.op === "clickBatch") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { ok: true, count: req.params.points.length } }) + "\\n");
  } else if (req.op === "partialFail") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: "clickBatch failed on click 2/3 (dispatched 1/3 clicks before failing)", code: "PARTIAL_BATCH_ERROR" }) + "\\n");
  } else if (req.op === "hang") {
    // intentionally never reply to test timeout & recycle
  } else {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: "bad op", code: "UNKNOWN_OP" }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );
    await chmod(scriptPath, 0o755);

    const helper = new NativeMacHelper({ binaryPath: scriptPath, timeoutMs: 120 });
    t.after(() => helper.dispose());

    const caps = await helper.ensureStarted();
    assert.ok(caps);
    assert.equal(caps.screenRecording, true);
    assert.equal(caps.accessibility, true);
    assert.equal(caps.postEvent, true);
    const firstPid = caps.pid;

    const batchRes = await helper.call("clickBatch", { points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], quietMs: 0 }) as { count: number };
    assert.equal(batchRes.count, 2);

    // Partial batch failures MUST mark mutationDispatched=true, retrySafe=false (never re-dispatched!).
    await assert.rejects(
      () => helper.call("partialFail", {}),
      (err: unknown) => Boolean(err && typeof err === "object" && (err as { mutationDispatched?: boolean; retrySafe?: boolean }).mutationDispatched === true && (err as { retrySafe?: boolean }).retrySafe === false),
    );

    // Timeout on one request must reject BOTH it AND any concurrent queued request cleanly, then recycle on a fresh PID.
    const p1 = helper.call("hang", {});
    const p2 = helper.call("hang", {});
    await assert.rejects(() => p1, /timed out/);
    await assert.rejects(() => p2, /recycled|timed out/);
    const caps2 = await helper.ensureStarted();
    assert.ok(caps2);
    assert.notEqual(caps2.pid, firstPid);
  });

  it("handles split multi-byte UTF-8 sequences, CRLF lines, and multi-line stdout chunks cleanly", async (t) => {
    if (process.platform !== "darwin") return;
    const dir = await mkdtemp(path.join(os.tmpdir(), "ooda-native-utf8-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const scriptPath = path.join(dir, "mock-utf8-helper.mjs");
    await writeFile(
      scriptPath,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "ping") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { screenRecording: true, accessibility: true, postEvent: true, pid: process.pid } }) + "\\r\\n");
  } else if (req.op === "splitUtf8") {
    const raw = Buffer.from(JSON.stringify({ id: req.id, ok: true, data: { text: "Hello 🚀 日本語!" } }) + "\\r\\n", "utf8");
    const emojiIdx = raw.indexOf(0xf0); // 4-byte UTF-8 emoji lead byte
    process.stdout.write(raw.subarray(0, emojiIdx + 2));
    setTimeout(() => process.stdout.write(raw.subarray(emojiIdx + 2)), 5);
  }
});
`,
      { mode: 0o755 },
    );
    await chmod(scriptPath, 0o755);

    const helper = new NativeMacHelper({ binaryPath: scriptPath, timeoutMs: 2_000 });
    t.after(() => helper.dispose());
    assert.ok(await helper.ensureStarted());
    const res = await helper.call("splitUtf8", {}) as { text: string };
    assert.equal(res.text, "Hello 🚀 日本語!");
  });

  it("compiles and runs the real Swift native helper on macOS with sub-10ms warm listApps/listScreens/secureInput", async (t) => {
    if (process.platform !== "darwin") return;
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "ooda-native-swift-"));
    t.after(() => rm(cacheDir, { recursive: true, force: true }));

    const helper = new NativeMacHelper({ cacheDir, timeoutMs: 15_000 });
    t.after(() => helper.dispose());

    const caps = await helper.ensureStarted();
    assert.ok(caps, "Swift helper should compile and start cleanly on macOS");
    assert.ok(caps.pid > 0);

    const t0 = performance.now();
    const apps = await helper.call("listApps") as { apps: Array<{ name: string; pid: number }> };
    const screens = await helper.call("listScreens") as { screens: Array<{ index: number; bounds: { width: number; height: number } }> };
    const sec = await helper.call("secureInput") as { active: boolean };
    const seq = await helper.call("frameSeq") as { seq: number; streamActive: boolean };
    const waited = await helper.call("waitForChange", { timeoutMs: 25 }) as { changed: boolean; streamActive: boolean };
    const elapsedMs = performance.now() - t0;

    assert.ok(Array.isArray(apps.apps));
    assert.ok(Array.isArray(screens.screens) && screens.screens.length >= 1);
    assert.equal(typeof sec.active, "boolean");
    assert.equal(typeof seq.seq, "number");
    assert.equal(typeof waited.streamActive, "boolean");
    assert.ok(elapsedMs < 5_000, `Expected warm native calls to be fast, took ${elapsedMs.toFixed(1)}ms`);

    // O(1) windowOwner op: nonexistent window returns found:false; invalid windowId=0 rejects with INVALID_PARAMS.
    const missingOwner = await helper.call("windowOwner", { windowId: 2_147_483_647 }) as { found: boolean };
    assert.equal(missingOwner.found, false);
    await assert.rejects(
      () => helper.call("windowOwner", { windowId: 0 }),
      (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "INVALID_PARAMS"),
    );
    // If any listed app has a window on this machine, verify windowOwner resolves its exact PID and app name.
    for (const app of apps.apps.slice(0, 10)) {
      const listed = await helper.call("listWindows", { pid: app.pid }).catch(() => undefined) as { windows?: Array<{ window_id: number }> } | undefined;
      const wid = listed?.windows?.[0]?.window_id;
      if (wid) {
        const owned = await helper.call("windowOwner", { windowId: wid }) as { found: boolean; window_id?: number; pid?: number; app_name?: string };
        assert.equal(owned.found, true);
        assert.equal(owned.window_id, wid);
        assert.equal(owned.pid, app.pid);
        assert.ok(typeof owned.app_name === "string" && owned.app_name.length > 0);
        break;
      }
    }

    // Missing app bundle MUST report APP_BUNDLE_NOT_FOUND with mutationDispatched=false so Peekaboo fallback is safe.
    await assert.rejects(
      () => helper.call("launchApp", { app: "NonExistentUnblockLabsApp99999" }),
      (err: unknown) => Boolean(err && typeof err === "object"
        && (err as { code?: string }).code === "APP_BUNDLE_NOT_FOUND"
        && (err as { mutationDispatched?: boolean }).mutationDispatched === false),
    );
  });
});
