import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { resolveSocketPath } from "./daemon.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const daemonScript = path.join(__dirname, "daemon.mjs");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rawSocketCall(socketPath, method, args, timeoutMs = 300_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Daemon call '${method}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.once("error", (err) => finish(err));

    socket.once("connect", () => {
      const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
      rl.once("line", (line) => {
        try {
          const res = JSON.parse(line);
          if (res.ok) finish(null, res.result);
          else finish(new Error(res.error || `Daemon error in '${method}'`));
        } catch (err) {
          finish(new Error(`Invalid daemon response: ${err.message}`));
        }
      });
      socket.write(JSON.stringify({ id: 1, method, args }) + "\n");
    });
  });
}

function spawnDetachedDaemon(socketPath) {
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      DSH_SOCKET_PATH: socketPath,
    },
  });
  child.unref();
}

export async function callDaemon(method, args = {}, options = {}) {
  const socketPath = options.socketPath || resolveSocketPath();
  const autoStart = options.autoStart !== false;

  try {
    return await rawSocketCall(socketPath, method, args);
  } catch (err) {
    const connFailed =
      err?.code === "ENOENT" ||
      err?.code === "ECONNREFUSED" ||
      err?.code === "ECONNRESET";
    if (!connFailed || !autoStart) {
      throw err;
    }
  }

  spawnDetachedDaemon(socketPath);

  const deadline = Date.now() + 5000;
  let lastErr = null;
  while (Date.now() < deadline) {
    await sleep(100);
    try {
      await rawSocketCall(socketPath, "ping", {}, 2000);
      return await rawSocketCall(socketPath, method, args);
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(
    `Failed to connect to dsh daemon at ${socketPath}: ${lastErr?.message || "timeout"}`
  );
}
