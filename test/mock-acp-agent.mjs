#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write((process.env.MOCK_DSH_VERSION || "0.3.0-rc.3") + "\n");
  process.exit(0);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

const CANONICAL_BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const sessions = new Map();
let nextReqId = 1000;
const pendingClientRequests = new Map();
const activeTimers = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendClientRequest(method, params) {
  return new Promise((resolve) => {
    const id = nextReqId++;
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Response to agent-initiated request (e.g., session/request_permission)
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingClientRequests.get(msg.id);
    if (resolve) {
      pendingClientRequests.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-dsh-acp", version: "0.1.0" },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = `acp_sess_${sessions.size + 1}`;
    // Write a marker file inside DSH_HOME to verify isolation does not touch live home.
    if (process.env.DSH_HOME) {
      fs.writeFileSync(
        path.join(process.env.DSH_HOME, "session-marker.txt"),
        sessionId
      );
    }
    const buildOptions = (s) => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: s.modelValue,
        options: [
          {
            group: "deepseek-official",
            name: "DeepSeek API",
            options: [
              { value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
              { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
              { value: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
            ],
          },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: s.effort,
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ];
    const sess = {
      cwd: msg.params.cwd,
      history: [],
      modelValue: '["deepseek-official","deepseek-v4-flash"]',
      effort: "high",
      buildOptions,
    };
    sessions.set(sessionId, sess);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId, configOptions: buildOptions(sess) },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const sess = sessions.get(msg.params?.sessionId);
    if (msg.params?.configId === "model") {
      sess.modelValue = msg.params.value;
    } else if (msg.params?.configId === "reasoning_effort") {
      sess.effort = msg.params.value;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: sess.buildOptions(sess) },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const active = activeTimers.get(sid);
    if (active) {
      clearTimeout(active.timer);
      activeTimers.delete(sid);
      send({
        jsonrpc: "2.0",
        id: active.rpcId,
        result: { stopReason: "cancelled" },
      });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const sess = sessions.get(sid);
    const blocks = msg.params.prompt || [];
    const text = blocks.filter((p) => p.type === "text").map((p) => p.text || "").join("\n");
    const imageBlocks = blocks.filter((p) => p.type === "image");
    sess.history.push(text);

    if (imageBlocks.length > 0) {
      try {
        for (const block of imageBlocks) {
          if (!CANONICAL_BASE64.test(block.data)) {
            throw new Error("image data must be canonical base64");
          }
          const decoded = Buffer.from(block.data, "base64");
          if (decoded.toString("base64") !== block.data) {
            throw new Error("image data must be canonical base64");
          }
        }
      } catch (err) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32603,
            message: `prompt was not queued: ${err?.message || String(err)}`,
          },
        });
        return;
      }
      const sizes = imageBlocks.map((b) => Buffer.from(b.data, "base64").byteLength).join(",");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `Received ${imageBlocks.length} image(s): ${imageBlocks.map((b) => b.mimeType).join(",")} (bytes=${sizes})`,
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: `Thinking about: ${text}` },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "usage_update",
          used: 12400,
          size: 128000,
        },
      },
    });

    if (text.includes("SLOW_TASK")) {
      const timer = setTimeout(() => {
        activeTimers.delete(sid);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Completed slow task." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }, 600);
      activeTimers.set(sid, { timer, rpcId: msg.id });
      return;
    }

    if (text.includes("CANCEL_ME")) {
      const timer = setTimeout(() => {
        activeTimers.delete(sid);
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }, 10_000);
      activeTimers.set(sid, { timer, rpcId: msg.id });
      return;
    }

    if (text.includes("WRITE_FILE")) {
      const perm = await sendClientRequest("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc_write", title: "Write output.txt", kind: "edit" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_write",
            title: "Write output.txt",
            kind: "edit",
            status: "in_progress",
            rawInput: { path: "output.txt", content: `turn=${sess.history.length}\n` },
          },
        },
      });

      if (perm?.outcome?.optionId === "allow_once") {
        fs.writeFileSync(path.join(sess.cwd, "output.txt"), `turn=${sess.history.length}\n`);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_write",
              status: "completed",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Wrote output.txt (dsh_home=${process.env.DSH_HOME})`,
              },
            },
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Write permission denied." },
            },
          },
        });
      }

      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (text.includes("READ_TOOL_030")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_read_030",
            title: "read_file",
            kind: "other",
            status: "in_progress",
            rawInput: { path: "README.md" },
          },
        },
      });
      const perm = await sendClientRequest("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc_read_030" },
        options: [
          { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject-once", kind: "reject_once", name: "Reject" },
        ],
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `DSH 0.3.0 read permission outcome: ${perm?.outcome?.optionId}`,
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (text.includes("READ_FILE")) {
      const perm = await sendClientRequest("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc_read", title: "Read README.md", kind: "read" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `Read permission outcome: ${perm?.outcome?.optionId}`,
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    // Default multi-turn response showing retained context
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `History count=${sess.history.length}; prev=${sess.history[0]}`,
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
