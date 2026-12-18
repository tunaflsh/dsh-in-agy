# dsh-in-agy

Antigravity plugin that bridges DeepSeek Harness (`dsh --profile acp`) into any Antigravity chat, subagent, workflow, `/swarm`, `/boost`, or `/teamwork` session via a zero-dependency local MCP server, companion CLI, and skill.

## What It Provides

- **MCP Server (`dsh_mcp`) + Companion CLI (`dsh-ctl`):**
  Both talk to one shared user-private (`0600`) Unix-socket daemon (`server/daemon.mjs`), so sessions created by `/swarm`, `/boost`, or `/teamwork` workers via `dsh-ctl` are visible to the coordinator's `dsh_mcp` tools and protected by the same orphan reaper.
  - `dsh_session_create` / `dsh-ctl create`: Spawns a persistent `dsh --profile acp` subprocess bound to a target `cwd` with an isolated temporary `DSH_HOME` by default. Selects `provider` (default `deepseek-official`), `model` (default `deepseek-flash` / DeepSeek-V4.1-Flash), and `reasoning_effort` (default `max`) via ACP `session/set_config_option`.
  - `dsh_prompt` / `dsh-ctl prompt`: Sends an initial task or multi-turn follow-up prompt—plus optional local `images` / `--image` file paths for vision tasks—into an existing ACP session, waiting up to `wait_seconds` before returning either the completed turn or a live `running` snapshot.
  - `dsh_wait` / `dsh-ctl wait`: Waits up to `wait_seconds` for an in-flight turn to finish and returns output, tool calls, and a `git status --short` / `git diff --stat` summary.
  - `dsh_status` / `dsh-ctl status`: Non-blocking progress and stderr inspection for one or all active sessions.
  - `dsh_cancel` / `dsh-ctl cancel`: Sends ACP `session/cancel` to interrupt a running turn.
  - `dsh_session_close` / `dsh-ctl close`: Terminates the `dsh` subprocess and removes its temporary `DSH_HOME`.
- **Skill (`dsh`):** Usage guide for driving persistent `dsh` ACP sessions from standalone chats, subagents, `/swarm`, `/boost`, and `/teamwork` workflows.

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
- `DSH_EXTRA_ARGS`: Optional extra CLI arguments as a JSON array or whitespace-separated string.
- `DSH_MAX_IMAGE_BYTES`: Override the maximum raw byte size for inline ACP image attachments before automatic WebP/JPEG compression via `magick`, `convert`, `ffmpeg`, or `sips`. By default, `dsh-in-agy` probes `dsh --version` and enforces `3000000` bytes on DSH `0.3.0+` or unknown versions to stay safely below upstream `dsh-acp`'s ~3.2 MiB base64 regex stack limit, while leaving pre-`0.3.0` versions uncapped. Set `0` to disable automatic compression.

## Prerequisites

- Working `dsh` binary on your desktop session `PATH` supporting `--profile acp`.
- Valid DeepSeek provider configuration and credentials in `~/.config/dsh` or `DEEPSEEK_API_KEY`.
- Node.js 20+.
