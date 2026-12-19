#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { callDaemon } from "./socket-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_URI = "ui://dsh/dashboard.html";
const DASHBOARD_MIME = "text/html;profile=mcp-app";

function readDashboardHtml() {
  const htmlPath =
    process.env.DSH_DASHBOARD_HTML ||
    path.join(__dirname, "..", "ui", "dist", "dashboard.html");
  return fs.readFileSync(htmlPath, "utf8");
}

const SERVER_INFO = {
  name: "dsh_mcp",
  version: "1.0.1",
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
  {
    name: "dsh_dashboard",
    title: "DSH Dashboard",
    description:
      "Open or refresh the live DSH sessions dashboard in the side pane or sidebar, showing active sessions, context window usage, tool activity, thoughts, output, and session controls.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session ID to focus in the dashboard.",
        },
      },
    },
    _meta: {
      ui: { resourceUri: DASHBOARD_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "DSH" },
          { type: "global", title: "DSH" },
        ],
      },
    },
  },
  {
    name: "dsh_dashboard_state",
    title: "DSH Dashboard State",
    description:
      "App-only live polling endpoint returning detailed DSH session state, context usage, turn history, tool events, thoughts, output, and stderr.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session ID to fetch detailed state for.",
        },
        include_git: {
          type: "boolean",
          default: false,
          description: "Include git status --short and git diff --stat when idle.",
        },
      },
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
];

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

const KNOWN_TOOLS = new Set(TOOLS.map((t) => t.name));

function isDaemonOfflineError(err) {
  return err?.code === "ENOENT" || err?.code === "ECONNREFUSED";
}

function summarizeSessionForDashboard(session) {
  const turn = session.current_turn;
  return {
    session_id: session.session_id,
    acp_session_id: session.acp_session_id,
    label: session.label,
    cwd: session.cwd,
    state: session.state,
    permission_mode: session.permission_mode,
    isolated_home: session.isolated_home,
    created_at: session.created_at,
    last_activity_at: session.last_activity_at,
    model: session.model,
    reasoning_effort: session.reasoning_effort,
    dsh_version: session.dsh_version,
    context_usage: session.context_usage,
    turn_count: session.turn_count,
    current_turn: turn
      ? {
          turn_id: turn.turn_id,
          status: turn.status,
          stop_reason: turn.stop_reason,
          error: turn.error,
          elapsed_seconds: turn.elapsed_seconds,
          last_event_at: turn.last_event_at,
          tool_count: Array.isArray(turn.tool_events) ? turn.tool_events.length : 0,
        }
      : null,
  };
}

async function handleDashboardTool(args = {}) {
  const focusedSessionId =
    typeof args.session_id === "string" && args.session_id.trim()
      ? args.session_id.trim()
      : null;
  let daemonRunning = true;
  let rawSessions = [];
  let updatedAt = new Date().toISOString();

  try {
    const raw = await callDaemon("dsh_status", {}, { autoStart: false });
    rawSessions = Array.isArray(raw?.sessions) ? raw.sessions : [];
    if (raw?.server_time) updatedAt = raw.server_time;
  } catch (err) {
    if (isDaemonOfflineError(err)) {
      daemonRunning = false;
    } else {
      throw err;
    }
  }

  const compactSessions = rawSessions.map(summarizeSessionForDashboard);
  const runningCount = compactSessions.filter((s) => s.state === "running").length;
  const summaryText = !daemonRunning
    ? "DSH daemon is not running (0 active sessions). Start a session with dsh_session_create or dsh-ctl create."
    : compactSessions.length === 0
      ? "DSH dashboard ready (0 active sessions)."
      : `DSH dashboard: ${compactSessions.length} session(s), ${runningCount} running.`;

  return {
    content: [{ type: "text", text: summaryText }],
    structuredContent: {
      daemon_running: daemonRunning,
      focused_session_id: focusedSessionId,
      sessions: compactSessions,
      updated_at: updatedAt,
    },
    isError: false,
  };
}

async function handleDashboardStateTool(args = {}) {
  const sessionId =
    typeof args.session_id === "string" && args.session_id.trim()
      ? args.session_id.trim()
      : null;
  const daemonArgs = {
    include_turns: true,
    include_git: Boolean(args.include_git),
    ...(sessionId ? { session_id: sessionId } : {}),
  };

  let payload;
  try {
    const raw = await callDaemon("dsh_status", daemonArgs, { autoStart: false });
    if (sessionId && raw && raw.session_id) {
      payload = {
        daemon_running: true,
        sessions: [raw],
        session: raw,
        updated_at: raw.last_activity_at || new Date().toISOString(),
      };
    } else {
      payload = {
        daemon_running: true,
        daemon_pid: raw?.daemon_pid,
        sessions: Array.isArray(raw?.sessions) ? raw.sessions : [],
        updated_at: raw?.server_time || new Date().toISOString(),
      };
    }
  } catch (err) {
    if (isDaemonOfflineError(err)) {
      payload = {
        daemon_running: false,
        sessions: [],
        updated_at: new Date().toISOString(),
      };
    } else if (sessionId && /Unknown dsh session_id/i.test(err?.message || "")) {
      payload = {
        daemon_running: true,
        sessions: [],
        missing_session_id: sessionId,
        updated_at: new Date().toISOString(),
      };
    } else {
      throw err;
    }
  }

  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

async function handleToolCall(name, args = {}) {
  if (!KNOWN_TOOLS.has(name)) {
    throw new Error(`Unknown tool: ${name}`);
  }
  if (name === "dsh_dashboard") {
    return handleDashboardTool(args);
  }
  if (name === "dsh_dashboard_state") {
    return handleDashboardStateTool(args);
  }
  const autoStart = name === "dsh_session_create";
  if (name === "dsh_status" && !args.session_id) {
    try {
      const payload = await callDaemon(name, args, { autoStart: false });
      return toolJson(payload);
    } catch (err) {
      if (isDaemonOfflineError(err)) {
        return toolJson({ sessions: [], daemon_running: false });
      }
      throw err;
    }
  }
  const payload = await callDaemon(name, args, { autoStart });
  return toolJson(payload);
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
          resources: {},
        },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "resources/list") {
      sendResult(id, {
        resources: [
          {
            uri: DASHBOARD_URI,
            name: "DSH Dashboard",
            description:
              "Live dashboard for DeepSeek Harness (dsh) ACP sessions, context usage, tool activity, and controls.",
            mimeType: DASHBOARD_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === "resources/read") {
      if (params?.uri !== DASHBOARD_URI) {
        sendError(id, -32602, `Unknown resource URI: ${params?.uri}`);
        return;
      }
      const html = readDashboardHtml();
      sendResult(id, {
        contents: [
          {
            uri: DASHBOARD_URI,
            mimeType: DASHBOARD_MIME,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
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

rl.on("close", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
