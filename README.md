# dsh-in-agy

Antigravity plugin that bridges DeepSeek Harness (`dsh --profile acp`) into any Antigravity chat, subagent, workflow, `/swarm`, `/boost`, or `/teamwork` session via a zero-dependency local MCP server, companion CLI, and skill.

## What It Provides

- **MCP Server (`dsh_mcp`) + Companion CLI (`dsh-ctl`):**
  Both talk to one shared user-private (`0600`) Unix-socket daemon (`server/daemon.mjs`), so sessions created by `/swarm`, `/boost`, or `/teamwork` workers via `dsh-ctl` are visible to the coordinator's `dsh_mcp` tools and protected by the same orphan reaper.
  - `dsh_session_create` / `dsh-ctl create`: Spawns a persistent `dsh --profile acp` subprocess bound to a target `cwd` with an isolated temporary `DSH_HOME` by default. Selects `provider` (default `deepseek-official`), `model` (default `deepseek-flash` / DeepSeek-V4.1-Flash), and `reasoning_effort` (default `max`) via ACP `session/set_config_option`.
  - `dsh_prompt` / `dsh-ctl prompt`: Sends an initial task or multi-turn follow-up prompt—plus optional local `images` / `--image` file paths for vision tasks—into an existing ACP session, waiting up to `wait_seconds` before returning either the completed turn or a live `running` snapshot.
  - `dsh_wait` / `dsh-ctl wait`: Waits up to `wait_seconds` for an in-flight turn to finish and returns output, tool calls, and a `git status --short` / `git diff --stat` summary.
  - `dsh_status` / `dsh-ctl status`: Non-blocking progress, `context_usage` window telemetry, and stderr inspection for one or all active sessions.
  - `dsh_cancel` / `dsh-ctl cancel`: Sends ACP `session/cancel` to interrupt a running turn.
  - `dsh_session_close` / `dsh-ctl close`: Terminates the `dsh` subprocess and removes its temporary `DSH_HOME`.
  - `dsh_dashboard`: Opens or refreshes the **DSH Dashboard** MCP App in the side pane or sidebar.
  - `dsh_dashboard_state`: App-only live polling endpoint supplying turn history, `context_usage`, tool events, thoughts, output, and stderr to the dashboard UI.
- **DSH Dashboard (MCP App):**
  Self-contained HTML app served from `ui://dsh/dashboard.html` with MIME type `text/html;profile=mcp-app`. Open it from the side pane **+** menu as **DSH**, from the global left sidebar as **DSH**, or by calling `dsh_dashboard`. It tracks live session status, context window usage from ACP `usage_update` notifications, tool call activity with input previews, assistant output, reasoning thoughts, recent turns, and stderr, and provides `Cancel Turn`, `Close Session` with two-click confirmation, `Git Status` toggle, and asynchronous follow-up prompts.
- **Skill (`dsh`):** Usage guide for driving persistent `dsh` ACP sessions from standalone chats, subagents, `/swarm`, `/boost`, and `/teamwork` workflows.

## Rebuilding the Dashboard UI

The committed `ui/dist/dashboard.html` bundle keeps runtime usage zero-dependency. After editing files under `ui/src/`, rebuild it with:

```bash
cd ui && npm install && npm run build
```

## Environment Variables (Optional)

Configure these in `mcp_config.json` under `env` or in your desktop session environment if needed:

- `DSH_COMMAND`: Override the `dsh` executable name or path. Defaults to `dsh`.
- `DSH_ACP_PROFILE`: Override the profile passed to `--profile`. Defaults to `acp`.
- `DSH_ACP_PATCH`: Optional default `--patch <path>` YAML overlay applied to all sessions.
- `DSH_DEFAULT_PROVIDER`: Default ACP provider ID. Defaults to `deepseek-official`.
- `DSH_DEFAULT_MODEL`: Default ACP model ID. Defaults to `deepseek-flash`.
- `DSH_DEFAULT_REASONING_EFFORT`: Default ACP reasoning effort (`off`, `low`, `high`, `max`). Defaults to `max`.
- `DSH_REAP_INTERVAL_MS`: Orphan-reaper check interval in milliseconds. Defaults to `30000`; set `0` to disable. Reaps sessions whose `cwd` worktree was deleted.
- `DSH_SESSION_IDLE_TTL_MINUTES`: Auto-close idle sessions after this many minutes of inactivity. Defaults to `30`; set `0` to disable.
- `DSH_SOCKET_PATH`: Override the Unix-socket path for the shared daemon. Defaults to `${XDG_RUNTIME_DIR:-/tmp}/dsh-mcp-<uid>.sock`.
- `DSH_SOURCE_HOME`: Source directory whose config and credentials are staged into each session's isolated temporary `DSH_HOME`. Defaults to `$DSH_HOME`, then `~/.config/dsh`, then `~/.dsh`.
- `DSH_DASHBOARD_HTML`: Override the HTML file path served for `ui://dsh/dashboard.html` during UI development. Defaults to `ui/dist/dashboard.html`.
- `DSH_EXTRA_ARGS`: Optional extra CLI arguments as a JSON array or whitespace-separated string.
- `DSH_MAX_IMAGE_BYTES`: Override the maximum raw byte size for inline ACP image attachments before automatic WebP/JPEG compression via `magick`, `convert`, `ffmpeg`, or `sips`. By default, `dsh-in-agy` probes `dsh --version` and enforces `3000000` bytes on DSH `0.3.0+` or unknown versions to stay safely below upstream `dsh-acp`'s ~3.2 MiB base64 regex stack limit, while leaving pre-`0.3.0` versions uncapped. Set `0` to disable automatic compression.

## Prerequisites

- Working `dsh` binary on your desktop session `PATH` supporting `--profile acp`.
- Valid DeepSeek provider configuration and credentials in `~/.config/dsh` or `DEEPSEEK_API_KEY`.
- Node.js 20+.
