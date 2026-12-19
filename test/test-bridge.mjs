#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import {
  compareSemver,
  loadImageContentBlocks,
  parseDshVersion,
  resolveDshVersionPolicy,
} from "../server/acp-client.mjs";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function createNoisyPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB
  const rowBytes = 1 + width * 3;
  const raw = Buffer.allocUnsafe(rowBytes * height);
  crypto.randomFillSync(raw);
  for (let y = 0; y < height; y++) {
    raw[y * rowBytes] = 0; // filter type None
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const mcpServerPath = path.join(pluginRoot, "server", "mcp-server.mjs");
const dshCtlPath = path.join(pluginRoot, "bin", "dsh-ctl");
const mockAgentPath = path.join(__dirname, "mock-acp-agent.mjs");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-test-"));
const testSocketPath = path.join(testRoot, "dsh-test.sock");
const mockAgentBin = path.join(testRoot, "mock-dsh");
fs.writeFileSync(
  mockAgentBin,
  `#!/bin/sh\nexec "${process.execPath}" "${mockAgentPath}" "$@"\n`,
  { mode: 0o755 }
);
const fakeSourceHome = path.join(testRoot, "source-dsh-home");
const fakeRepo = path.join(testRoot, "worktree-repo");

try {
  // 1. Prepare fake source DSH_HOME with config + forbidden live state.
  fs.mkdirSync(path.join(fakeSourceHome, "profiles", "acp"), { recursive: true });
  fs.mkdirSync(path.join(fakeSourceHome, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(fakeSourceHome, "settings.yaml"), "model: deepseek-chat\n");
  fs.writeFileSync(path.join(fakeSourceHome, ".credentials.yaml"), "api_key: test-only\n");
  fs.writeFileSync(
    path.join(fakeSourceHome, "profiles", "acp", "config.yaml"),
    "profile: acp\n"
  );
  fs.writeFileSync(path.join(fakeSourceHome, "sessions", "live.db"), "DO_NOT_COPY");
  fs.writeFileSync(path.join(fakeSourceHome, "live.log"), "DO_NOT_COPY");

  // 2. Prepare fake git worktree repo.
  fs.mkdirSync(fakeRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: fakeRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: fakeRepo });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: fakeRepo });
  fs.writeFileSync(path.join(fakeRepo, "README.md"), "# Test Repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: fakeRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: fakeRepo });

  // 3. Spawn MCP server pointing DSH_COMMAND at our mock ACP agent and isolated socket.
  const testEnv = {
    ...process.env,
    DSH_COMMAND: mockAgentBin,
    DSH_SOURCE_HOME: fakeSourceHome,
    DSH_REAP_INTERVAL_MS: "150",
    DSH_SOCKET_PATH: testSocketPath,
  };
  const proc = spawn(process.execPath, [mcpServerPath], {
    env: testEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;

  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function rpc(method, params) {
    return new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async function callTool(name, args = {}) {
    const res = await rpc("tools/call", { name, arguments: args });
    assert.ok(res.result, `Expected result for ${name}, got ${JSON.stringify(res)}`);
    const parsed = JSON.parse(res.result.content[0].text);
    return {
      isError: Boolean(res.result.isError),
      data: parsed,
      raw: res.result,
    };
  }

  // Test 1: MCP initialize & tools/list
  const initRes = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  });
  assert.equal(initRes.result.protocolVersion, "2025-03-26");
  assert.equal(initRes.result.serverInfo.name, "dsh_mcp");
  assert.ok(initRes.result.capabilities.resources, "Expected capabilities.resources");

  const listRes = await rpc("tools/list", {});
  const toolNames = listRes.result.tools.map((t) => t.name).sort();
  assert.deepEqual(toolNames, [
    "dsh_cancel",
    "dsh_dashboard",
    "dsh_dashboard_state",
    "dsh_prompt",
    "dsh_session_close",
    "dsh_session_create",
    "dsh_status",
    "dsh_wait",
  ]);
  const dashboardTool = listRes.result.tools.find((t) => t.name === "dsh_dashboard");
  assert.equal(dashboardTool._meta?.ui?.resourceUri, "ui://dsh/dashboard.html");
  assert.deepEqual(
    dashboardTool._meta?.["com.google.antigravity/ui"]?.entrypoints?.map((e) => e.type).sort(),
    ["aux_pane", "global"]
  );
  const dashboardStateTool = listRes.result.tools.find((t) => t.name === "dsh_dashboard_state");
  assert.deepEqual(dashboardStateTool._meta?.ui?.visibility, ["app"]);

  // Test 2: Create isolated auto_allow session & run write task
  const created = await callTool("dsh_session_create", {
    cwd: fakeRepo,
    label: "worker-1",
    permission_mode: "auto_allow",
  });
  assert.equal(created.isError, false);
  const sid = created.data.session_id;
  assert.equal(created.data.state, "idle");
  assert.equal(created.data.isolated_home, true);
  assert.deepEqual(created.data.model, {
    provider: "deepseek-official",
    model: "deepseek-flash",
  });
  assert.equal(created.data.reasoning_effort, "max");
  assert.equal(created.data.image_prompts_supported, true);
  assert.equal(created.data.dsh_version, "0.3.0-rc.3");
  assert.equal(created.data.max_inline_image_bytes, 3_000_000);

  const turn1 = await callTool("dsh_prompt", {
    session_id: sid,
    prompt: "WRITE_FILE please",
    wait_seconds: 10,
  });
  assert.equal(turn1.isError, false);
  assert.equal(turn1.data.current_turn.status, "completed");
  assert.match(turn1.data.current_turn.output, /Wrote output\.txt/);
  assert.equal(turn1.data.git.is_git_repo, true);
  assert.match(turn1.data.git.status_short, /\?\? output\.txt/);

  // Verify isolated DSH_HOME contents & live home untouched
  const dshHomeMatch = turn1.data.current_turn.output.match(/dsh_home=([^)]+)/);
  assert.ok(dshHomeMatch, "Expected dsh_home path in mock output");
  const isolatedDir = dshHomeMatch[1];
  assert.notEqual(isolatedDir, fakeSourceHome);
  assert.ok(fs.existsSync(path.join(isolatedDir, "settings.yaml")));
  assert.ok(fs.existsSync(path.join(isolatedDir, ".credentials.yaml")));
  assert.ok(fs.existsSync(path.join(isolatedDir, "profiles", "acp", "config.yaml")));
  assert.equal(fs.existsSync(path.join(isolatedDir, "sessions", "live.db")), false);
  assert.equal(fs.existsSync(path.join(isolatedDir, "live.log")), false);
  assert.equal(fs.existsSync(path.join(fakeSourceHome, "session-marker.txt")), false);

  // Test 3: Multi-turn follow-up retains session history
  const turn2 = await callTool("dsh_prompt", {
    session_id: sid,
    prompt: "Follow-up after review",
    wait_seconds: 10,
  });
  assert.equal(turn2.data.current_turn.status, "completed");
  assert.match(turn2.data.current_turn.output, /History count=2; prev=WRITE_FILE please/);

  // Test 4: Async start (wait_seconds=0) + dsh_status + dsh_wait
  const asyncStart = await callTool("dsh_prompt", {
    session_id: sid,
    prompt: "SLOW_TASK run",
    wait_seconds: 0,
  });
  assert.equal(asyncStart.data.current_turn.status, "running");

  const statusWhileRunning = await callTool("dsh_status", { session_id: sid });
  assert.equal(statusWhileRunning.data.state, "running");

  const waited = await callTool("dsh_wait", { session_id: sid, wait_seconds: 5 });
  assert.equal(waited.data.current_turn.status, "completed");
  assert.match(waited.data.current_turn.output, /Completed slow task\./);

  // Test 5: Cancellation via dsh_cancel
  const cancelStart = await callTool("dsh_prompt", {
    session_id: sid,
    prompt: "CANCEL_ME",
    wait_seconds: 0,
  });
  assert.equal(cancelStart.data.current_turn.status, "running");

  const cancelRes = await callTool("dsh_cancel", { session_id: sid });
  assert.equal(cancelRes.data.cancel_sent, true);

  const afterCancel = await callTool("dsh_wait", { session_id: sid, wait_seconds: 5 });
  assert.equal(afterCancel.data.current_turn.status, "cancelled");
  assert.equal(afterCancel.data.current_turn.stop_reason, "cancelled");

  // Test 6: Close session removes isolated temp DSH_HOME
  const closed = await callTool("dsh_session_close", { session_id: sid });
  assert.equal(closed.data.closed, true);
  assert.equal(fs.existsSync(isolatedDir), false, "Isolated DSH_HOME should be cleaned up");

  // Test 7: read_only permission mode + explicit model/effort override + image attachment
  const roSession = await callTool("dsh_session_create", {
    cwd: fakeRepo,
    label: "reviewer",
    permission_mode: "read_only",
    model: "deepseek-v4-pro",
    reasoning_effort: "low",
  });
  const roSid = roSession.data.session_id;
  assert.deepEqual(roSession.data.model, {
    provider: "deepseek-official",
    model: "deepseek-v4-pro",
  });
  assert.equal(roSession.data.reasoning_effort, "low");

  const samplePng = path.join(testRoot, "pixel.png");
  fs.writeFileSync(
    samplePng,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    )
  );
  const imgTurn = await callTool("dsh_prompt", {
    session_id: roSid,
    prompt: "Inspect this screenshot",
    images: [samplePng],
    wait_seconds: 5,
  });
  assert.equal(imgTurn.isError, false);
  assert.match(imgTurn.data.current_turn.output, /Received 1 image\(s\): image\/png/);

  const roRead = await callTool("dsh_prompt", {
    session_id: roSid,
    prompt: "READ_FILE",
    wait_seconds: 5,
  });
  assert.match(roRead.data.current_turn.output, /Read permission outcome: allow_once/);

  const roRead030 = await callTool("dsh_prompt", {
    session_id: roSid,
    prompt: "READ_TOOL_030",
    wait_seconds: 5,
  });
  assert.match(
    roRead030.data.current_turn.output,
    /DSH 0\.3\.0 read permission outcome: allow-once/
  );

  const roWrite = await callTool("dsh_prompt", {
    session_id: roSid,
    prompt: "WRITE_FILE",
    wait_seconds: 5,
  });
  assert.match(roWrite.data.current_turn.output, /Write permission denied\./);

  await callTool("dsh_session_close", { session_id: roSid });

  // Test 8: Orphan reaper automatically closes sessions whose cwd worktree is deleted
  const ephemeralWorktree = path.join(testRoot, "ephemeral-worktree");
  fs.mkdirSync(ephemeralWorktree, { recursive: true });
  const orphanSession = await callTool("dsh_session_create", {
    cwd: ephemeralWorktree,
    label: "killed-worker",
  });
  const orphanSid = orphanSession.data.session_id;
  const orphanTurn = await callTool("dsh_prompt", {
    session_id: orphanSid,
    prompt: "WRITE_FILE",
    wait_seconds: 5,
  });
  const orphanHomeMatch = orphanTurn.data.current_turn.output.match(/dsh_home=([^)]+)/);
  assert.ok(orphanHomeMatch, "Expected orphan dsh_home path");
  const orphanHomeDir = orphanHomeMatch[1];
  assert.ok(fs.existsSync(orphanHomeDir));

  // Simulate swarm(action="kill") deleting the worker's share/branch worktree.
  fs.rmSync(ephemeralWorktree, { recursive: true, force: true });
  await new Promise((r) => setTimeout(r, 450));

  const remaining = await callTool("dsh_status", {});
  assert.equal(
    remaining.data.sessions.some((s) => s.session_id === orphanSid),
    false,
    "Orphaned session should be reaped after worktree deletion"
  );
  assert.equal(
    fs.existsSync(orphanHomeDir),
    false,
    "Orphaned temp DSH_HOME should be cleaned up by reaper"
  );

  // Test 9: dsh-ctl CLI shares the exact same daemon socket as dsh_mcp
  const cliCreated = JSON.parse(
    execFileSync(
      process.execPath,
      [dshCtlPath, "create", "--cwd", fakeRepo, "--label", "swarm-cli-worker"],
      { env: testEnv, encoding: "utf8" }
    )
  );
  assert.equal(cliCreated.label, "swarm-cli-worker");
  assert.deepEqual(cliCreated.model, {
    provider: "deepseek-official",
    model: "deepseek-flash",
  });

  // Coordinator sees the CLI-created session via MCP dsh_status
  const mcpSeesCli = await callTool("dsh_status", { session_id: cliCreated.session_id });
  assert.equal(mcpSeesCli.data.label, "swarm-cli-worker");

  // CLI sends prompt and closes session
  const cliPrompted = JSON.parse(
    execFileSync(
      process.execPath,
      [dshCtlPath, "prompt", cliCreated.session_id, "Hello from CLI", "--wait", "5"],
      { env: testEnv, encoding: "utf8" }
    )
  );
  assert.equal(cliPrompted.current_turn.status, "completed");

  // Test 10: Oversized PNG (>3.4 MB) passed via relative --image path to dsh-ctl
  // is automatically compressed below the upstream dsh-acp regex stack limit (~3.2 MiB).
  const imgSubdir = path.join(testRoot, "cli-images");
  fs.mkdirSync(imgSubdir, { recursive: true });
  const hugePng = path.join(imgSubdir, "huge [1].png");
  fs.writeFileSync(hugePng, createNoisyPng(1200, 1000));
  const hugePngSize = fs.statSync(hugePng).size;
  assert.ok(
    hugePngSize > 3_400_000,
    `Expected synthetic PNG > 3.4 MB to trigger upstream regex cliff, got ${hugePngSize}`
  );

  const cliImgPrompted = JSON.parse(
    execFileSync(
      process.execPath,
      [
        dshCtlPath,
        "prompt",
        cliCreated.session_id,
        "Inspect huge screenshot",
        "--image",
        "./huge [1].png",
        "--wait",
        "15",
      ],
      { cwd: imgSubdir, env: testEnv, encoding: "utf8" }
    )
  );
  assert.equal(cliImgPrompted.current_turn.status, "completed");
  assert.match(
    cliImgPrompted.current_turn.output,
    /Received 1 image\(s\): image\/(webp|jpeg) \(bytes=(\d+)\)/
  );
  const compressedBytes = Number(
    cliImgPrompted.current_turn.output.match(/bytes=(\d+)/)[1]
  );
  assert.ok(
    compressedBytes > 0 && compressedBytes <= 3_000_000,
    `Expected compressed image <= 3,000,000 bytes, got ${compressedBytes}`
  );

  // Test 11: Clear error when an oversized image cannot be compressed because no tools exist,
  // and maxImageBytes=0 disables compression (pass-through).
  const passthroughBlocks = await loadImageContentBlocks([hugePng], { maxImageBytes: 0 });
  assert.equal(passthroughBlocks.length, 1);
  assert.equal(passthroughBlocks[0].mimeType, "image/png");
  assert.equal(
    Buffer.from(passthroughBlocks[0].data, "base64").byteLength,
    hugePngSize
  );

  const savedPath = process.env.PATH;
  try {
    process.env.PATH = "";
    await assert.rejects(
      () => loadImageContentBlocks([hugePng], { maxImageBytes: 3_000_000 }),
      /exceeds the safe ACP inline-image limit.*no supported image tool/
    );
  } finally {
    process.env.PATH = savedPath;
  }

  // Test 12: DSH version parsing, semver comparison, and version-aware policy
  const v029 = parseDshVersion("0.2.9");
  const v030rc3 = parseDshVersion("0.3.0-rc.3");
  const v030 = parseDshVersion("0.3.0");
  assert.ok(compareSemver(v029, v030rc3) < 0);
  assert.ok(compareSemver(v030rc3, v030) < 0);
  assert.equal(resolveDshVersionPolicy(v029).inlineImageRegexBug, false);
  assert.equal(resolveDshVersionPolicy(v029).maxInlineImageBytes, 0);
  assert.equal(resolveDshVersionPolicy(v030rc3).inlineImageRegexBug, true);
  assert.equal(resolveDshVersionPolicy(v030rc3).maxInlineImageBytes, 3_000_000);
  assert.equal(resolveDshVersionPolicy(null).inlineImageRegexBug, true);
  assert.equal(resolveDshVersionPolicy(v030rc3, { maxImageBytes: 0 }).maxInlineImageBytes, 0);

  const legacySession = await callTool("dsh_session_create", {
    cwd: fakeRepo,
    label: "legacy-029",
    env: { MOCK_DSH_VERSION: "0.2.9" },
  });
  assert.equal(legacySession.data.dsh_version, "0.2.9");
  assert.equal(legacySession.data.max_inline_image_bytes, undefined);
  await callTool("dsh_session_close", { session_id: legacySession.data.session_id });

  // Test 13: usage_update context tracking & MCP App dashboard resources/tools
  const resList = await rpc("resources/list", {});
  assert.ok(
    Array.isArray(resList.result?.resources) &&
      resList.result.resources.some(
        (r) => r.uri === "ui://dsh/dashboard.html" && r.mimeType === "text/html;profile=mcp-app"
      ),
    "Expected ui://dsh/dashboard.html resource in resources/list"
  );

  const resRead = await rpc("resources/read", { uri: "ui://dsh/dashboard.html" });
  const resItem = resRead.result?.contents?.[0];
  assert.equal(resItem?.uri, "ui://dsh/dashboard.html");
  assert.equal(resItem?.mimeType, "text/html;profile=mcp-app");
  assert.ok(
    typeof resItem?.text === "string" && resItem.text.includes("<!doctype html>"),
    "Expected valid HTML content from resources/read"
  );
  assert.equal(/<link\b|<script\b[^>]*\bsrc=/i.test(resItem.text), false);

  const badRead = await rpc("resources/read", { uri: "ui://dsh/unknown.html" });
  assert.equal(badRead.error?.code, -32602);

  // Verify context_usage & tool event metadata via live session
  const dashStatus = await callTool("dsh_status", { session_id: cliCreated.session_id });
  assert.equal(dashStatus.data.context_usage?.used, 12400);
  assert.equal(dashStatus.data.context_usage?.size, 128000);
  assert.equal(dashStatus.data.context_usage?.percent, 9.7);

  // Verify tool_call preserves startedAt and inputPreview while recording finishedAt on update
  const toolVerify = await callTool("dsh_prompt", {
    session_id: cliCreated.session_id,
    prompt: "WRITE_FILE verify tool metadata",
    wait_seconds: 5,
  });
  const writeEvt = toolVerify.data.current_turn.tool_events.find(
    (e) => e.toolCallId === "tc_write"
  );
  assert.ok(writeEvt, "Expected tc_write tool event");
  assert.ok(writeEvt.startedAt, "Expected startedAt on tool event");
  assert.ok(writeEvt.finishedAt, "Expected finishedAt on completed tool event");
  assert.match(writeEvt.inputPreview, /output\.txt/);

  // Verify dsh_dashboard (empty args {}) and dsh_dashboard_state return structuredContent
  const dashOpen = await rpc("tools/call", { name: "dsh_dashboard", arguments: {} });
  assert.equal(dashOpen.result.isError, false);
  assert.equal(dashOpen.result.structuredContent?.daemon_running, true);
  assert.ok(Array.isArray(dashOpen.result.structuredContent?.sessions));
  const compactCli = dashOpen.result.structuredContent.sessions.find(
    (s) => s.session_id === cliCreated.session_id
  );
  assert.ok(compactCli, "Expected cliCreated session in dsh_dashboard");
  assert.equal(compactCli.context_usage?.percent, 9.7);
  assert.equal(compactCli.current_turn?.output, undefined);

  const dashState = await rpc("tools/call", {
    name: "dsh_dashboard_state",
    arguments: { include_git: false },
  });
  assert.equal(dashState.result.isError, false);
  assert.equal(dashState.result.structuredContent?.daemon_running, true);
  const fullCli = dashState.result.structuredContent.sessions.find(
    (s) => s.session_id === cliCreated.session_id
  );
  assert.ok(fullCli, "Expected cliCreated session in dsh_dashboard_state");
  assert.equal(fullCli.context_usage?.used, 12400);
  assert.equal(fullCli.context_usage?.size, 128000);
  assert.equal(fullCli.context_usage?.percent, 9.7);
  assert.ok(Array.isArray(fullCli.turns) && fullCli.turns.length >= 2);
  assert.ok(fullCli.turns.every((t) => typeof t.prompt_preview === "string"));

  const cliClosed = JSON.parse(
    execFileSync(
      process.execPath,
      [dshCtlPath, "close", cliCreated.session_id],
      { env: testEnv, encoding: "utf8" }
    )
  );
  assert.equal(cliClosed.closed, true);

  // Stop isolated test daemon cleanly
  execFileSync(process.execPath, [dshCtlPath, "stop-daemon"], {
    env: testEnv,
    encoding: "utf8",
  });

  proc.stdin.end();
  await new Promise((resolve) => proc.once("close", resolve));

  console.log("ALL 13 INTEGRATION TESTS PASSED");
} finally {
  fs.rmSync(testRoot, { recursive: true, force: true });
}
