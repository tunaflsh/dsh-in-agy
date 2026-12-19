#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { AcpSessionManager } from "./acp-client.mjs";

export function resolveSocketPath() {
  if (process.env.DSH_SOCKET_PATH) {
    return process.env.DSH_SOCKET_PATH;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  const baseDir =
    runtimeDir && fs.existsSync(runtimeDir) ? runtimeDir : os.tmpdir();
  return path.join(baseDir, `dsh-mcp-${uid}.sock`);
}

function clampWait(value, defaultVal, minVal = 0, maxVal = 240) {
  if (typeof value !== "number" || Number.isNaN(value)) return defaultVal;
  return Math.max(minVal, Math.min(maxVal, value));
}

export async function dispatchTool(manager, name, args = {}) {
  switch (name) {
    case "ping":
      return { ok: true, pid: process.pid };

    case "dsh_session_create": {
      if (!args.cwd || typeof args.cwd !== "string") {
        throw new Error("Parameter 'cwd' (absolute path) is required.");
      }
      const session = await manager.createSession({
        cwd: args.cwd,
        label: args.label,
        permissionMode: args.permission_mode || "auto_allow",
        provider: args.provider,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        patchPath: args.patch_path,
        isolateHome: args.isolate_home !== false,
        env: args.env,
      });
      return session.snapshot(false);
    }

    case "dsh_prompt": {
      if (!args.session_id || !args.prompt) {
        throw new Error("Parameters 'session_id' and 'prompt' are required.");
      }
      const session = manager.getSession(args.session_id);
      const waitSeconds = clampWait(args.wait_seconds, 45, 0, 240);
      await session.startPrompt(String(args.prompt), args.images || []);
      await session.waitForTurn(waitSeconds);
      return session.snapshot(true);
    }

    case "dsh_wait": {
      if (!args.session_id) {
        throw new Error("Parameter 'session_id' is required.");
      }
      const session = manager.getSession(args.session_id);
      const waitSeconds = clampWait(args.wait_seconds, 60, 1, 240);
      await session.waitForTurn(waitSeconds);
      return session.snapshot(true);
    }

    case "dsh_status": {
      if (args.session_id) {
        const session = manager.getSession(args.session_id);
        return session.snapshot(Boolean(args.include_git), {
          includeTurns: Boolean(args.include_turns),
        });
      }
      return {
        sessions: await manager.listSnapshots({
          includeTurns: Boolean(args.include_turns),
          includeGit: Boolean(args.include_git),
        }),
        daemon_pid: process.pid,
        server_time: new Date().toISOString(),
      };
    }

    case "dsh_cancel": {
      if (!args.session_id) {
        throw new Error("Parameter 'session_id' is required.");
      }
      const session = manager.getSession(args.session_id);
      const cancelled = session.cancelActiveTurn();
      return {
        session_id: args.session_id,
        cancel_sent: cancelled,
        state: session.state,
      };
    }

    case "dsh_session_close": {
      if (!args.session_id) {
        throw new Error("Parameter 'session_id' is required.");
      }
      return manager.closeSession(args.session_id);
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function isSocketAlive(socketPath) {
  return new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(alive);
    };
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.setTimeout(500, () => finish(false));
  });
}

async function runDaemon() {
  const socketPath = resolveSocketPath();
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });

  if (fs.existsSync(socketPath)) {
    if (await isSocketAlive(socketPath)) {
      process.exit(0);
    }
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // Ignore race if already removed.
    }
  }

  const manager = new AcpSessionManager();
  let shuttingDown = false;

  const server = net.createServer((socket) => {
    const rl = readline.createInterface({
      input: socket,
      crlfDelay: Infinity,
    });

    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req;
      try {
        req = JSON.parse(trimmed);
      } catch (err) {
        if (!socket.destroyed) {
          socket.write(
            JSON.stringify({ id: null, ok: false, error: `Invalid JSON: ${err.message}` }) + "\n"
          );
        }
        return;
      }

      const id = req.id ?? null;
      const method = req.method;
      const args = req.args || {};

      if (method === "daemon_shutdown") {
        if (!socket.destroyed) {
          socket.write(JSON.stringify({ id, ok: true, result: { stopping: true } }) + "\n");
        }
        shutdown();
        return;
      }

      try {
        const result = await dispatchTool(manager, method, args);
        if (!socket.destroyed) {
          socket.write(JSON.stringify({ id, ok: true, result }) + "\n");
        }
      } catch (err) {
        if (!socket.destroyed) {
          socket.write(
            JSON.stringify({ id, ok: false, error: err?.message || String(err) }) + "\n"
          );
        }
      }
    });
  });

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      server.close();
    } catch {
      // Ignore.
    }
    await manager.closeAll();
    try {
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    } catch {
      // Ignore.
    }
    process.exit(0);
  }

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      // Another daemon won the startup race.
      process.exit(0);
    }
    process.stderr.write(`[dsh-daemon] listen error: ${err.message}\n`);
    process.exit(1);
  });

  server.listen(socketPath, () => {
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // Best-effort permissions tightening.
    }
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  runDaemon();
}
