#!/usr/bin/env node
import readline from "node:readline";
import { AcpSessionManager } from "./acp-client.mjs";

const SERVER_INFO = {
  name: "dsh_mcp",
  version: "1.0.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);

const TOOLS = [
  {
    name: "dsh_session_create",
    description:
      "Start a persistent DeepSeek Harness (dsh --profile acp) session pinned to a target working directory or isolated Git worktree. Uses an isolated temporary DSH_HOME by default so concurrent sessions never collide on live config or session state.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description:
            "Absolute path to the working directory or Git worktree for this dsh session.",
        },
        label: {
          type: "string",
          description: "Optional human-readable label (e.g., task or worker name).",
        },
        permission_mode: {
          type: "string",
          enum: ["auto_allow", "read_only", "deny"],
          default: "auto_allow",
          description:
            "How to answer ACP session/request_permission prompts: auto_allow (default, for coding and test runs), read_only (allow inspection/search only), or deny.",
        },
        provider: {
          type: "string",
          default: "deepseek-official",
          description:
            "DeepSeek provider ID configured in dsh (default: deepseek-official).",
        },
        model: {
          type: "string",
          default: "deepseek-flash",
          description:
            "Model ID to select via ACP configOptions (default: deepseek-flash, i.e., DeepSeek-V4.1-Flash; e.g., deepseek-v4-pro).",
        },
        reasoning_effort: {
          type: "string",
          enum: ["off", "low", "high", "max"],
          default: "max",
          description:
            "Reasoning effort level selected via ACP configOptions (default: max).",
        },
        patch_path: {
          type: "string",
          description: "Optional absolute path to a dsh YAML patch file passed via --patch.",
        },
        isolate_home: {
          type: "boolean",
          default: true,
          description:
            "Stage config/credentials into a throwaway /tmp DSH_HOME for this session and remove it on close (default true).",
        },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional environment variable overrides for the dsh child process.",
        },
      },
      required: ["cwd"],
    },
  },
  {
    name: "dsh_prompt",
    description:
      "Send a task or multi-turn follow-up prompt to an active dsh ACP session. Waits up to wait_seconds (default 45, max 240); if dsh is still working, returns status='running' with progress so you can call dsh_wait without hitting MCP timeouts.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session ID returned by dsh_session_create.",
        },
        prompt: {
          type: "string",
          description: "Task instructions or follow-up feedback for dsh.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional absolute paths to local image files (.png, .jpg, .jpeg, .webp, .gif) attached natively as ACP image prompt blocks for vision tasks.",
        },
        wait_seconds: {
          type: "number",
          default: 45,
          minimum: 0,
          maximum: 240,
          description:
            "Seconds to wait before returning (0 starts asynchronously and returns immediately).",
        },
      },
      required: ["session_id", "prompt"],
    },
  },
  {
    name: "dsh_wait",
    description:
      "Wait up to wait_seconds for the active turn in a dsh ACP session to finish, returning output, tool calls, and a git diff summary once complete.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session ID returned by dsh_session_create.",
        },
        wait_seconds: {
          type: "number",
          default: 60,
          minimum: 1,
          maximum: 240,
          description: "Maximum seconds to wait before returning a progress snapshot.",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "dsh_status",
    description:
      "Inspect non-blocking status, progress, tool calls, and recent stderr for one dsh session or all active sessions.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session ID. Omit to list all active sessions.",
        },
        include_git: {
          type: "boolean",
          default: false,
          description: "Include git status --short and git diff --stat when idle.",
        },
      },
    },
  },
  {
    name: "dsh_cancel",
    description:
      "Send an ACP session/cancel notification to interrupt an in-flight turn cleanly.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session ID whose active turn should be cancelled.",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "dsh_session_close",
    description:
      "Close a persistent dsh ACP session, terminate its subprocess, and remove its isolated temporary DSH_HOME directory.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session ID to close.",
        },
      },
      required: ["session_id"],
    },
  },
];

const manager = new AcpSessionManager();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: "2.0", id, error });
}

function toolJson(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function clampWait(value, defaultVal, minVal = 0, maxVal = 240) {
  if (typeof value !== "number" || Number.isNaN(value)) return defaultVal;
  return Math.max(minVal, Math.min(maxVal, value));
}

async function handleToolCall(name, args = {}) {
  switch (name) {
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
      return toolJson(await session.snapshot(false));
    }

    case "dsh_prompt": {
      if (!args.session_id || !args.prompt) {
        throw new Error("Parameters 'session_id' and 'prompt' are required.");
      }
      const session = manager.getSession(args.session_id);
      const waitSeconds = clampWait(args.wait_seconds, 45, 0, 240);
      session.startPrompt(String(args.prompt), args.images || []);
      await session.waitForTurn(waitSeconds);
      return toolJson(await session.snapshot(true));
    }

    case "dsh_wait": {
      if (!args.session_id) {
        throw new Error("Parameter 'session_id' is required.");
      }
      const session = manager.getSession(args.session_id);
      const waitSeconds = clampWait(args.wait_seconds, 60, 1, 240);
      await session.waitForTurn(waitSeconds);
      return toolJson(await session.snapshot(true));
    }

    case "dsh_status": {
      if (args.session_id) {
        const session = manager.getSession(args.session_id);
        return toolJson(await session.snapshot(Boolean(args.include_git)));
      }
      return toolJson({ sessions: await manager.listSnapshots() });
    }

    case "dsh_cancel": {
      if (!args.session_id) {
        throw new Error("Parameter 'session_id' is required.");
      }
      const session = manager.getSession(args.session_id);
      const cancelled = session.cancelActiveTurn();
      return toolJson({
        session_id: args.session_id,
        cancel_sent: cancelled,
        state: session.state,
      });
    }

    case "dsh_session_close": {
      if (!args.session_id) {
        throw new Error("Parameter 'session_id' is required.");
      }
      return toolJson(await manager.closeSession(args.session_id));
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id and expect no response.
  if (id === undefined) {
    return;
  }

  try {
    if (method === "initialize") {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : "2024-11-05";
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        sendResult(id, result);
      } catch (err) {
        sendResult(
          id,
          toolJson({ error: err?.message || String(err) }, true)
        );
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  handleRequest(msg);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await manager.closeAll();
  process.exit(0);
}

rl.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
