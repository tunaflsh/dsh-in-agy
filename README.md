# dsh

Antigravity plugin that bridges DeepSeek Harness (`dsh --profile acp`) into Antigravity and `/swarm` via a zero-dependency local MCP server plus a `/swarm` delegation skill.

## What It Provides

- **MCP Server (`dsh_mcp`):**
  - `dsh_session_create`: Spawns a persistent `dsh --profile acp` subprocess bound to a specific `cwd` worktree with an isolated temporary `DSH_HOME` by default.
  - `dsh_prompt`: Sends an initial task or multi-turn follow-up prompt into an existing ACP session, waiting up to `wait_seconds` before returning either the completed turn or a live `running` snapshot.
  - `dsh_wait`: Waits up to `wait_seconds` for an in-flight turn to finish and returns output, tool calls, and a `git status --short` / `git diff --stat` summary.
  - `dsh_status`: Non-blocking progress and stderr inspection for one or all active sessions.
  - `dsh_cancel`: Sends ACP `session/cancel` to interrupt a running turn.
  - `dsh_session_close`: Terminates the `dsh` subprocess and removes its temporary `DSH_HOME`.
- **Skill (`dsh-worker`):** Playbook for `/swarm` coordinators and workers delegating coding or review work to persistent `dsh` ACP sessions inside isolated `share` or `branch` worktrees.

## Environment Variables (Optional)

Configure these in `mcp_config.json` under `env` or in your desktop session environment if needed:

- `DSH_COMMAND`: Override the `dsh` executable name or path. Defaults to `dsh`.
- `DSH_ACP_PROFILE`: Override the profile passed to `--profile`. Defaults to `acp`.
- `DSH_ACP_PATCH`: Optional default `--patch <path>` YAML overlay applied to all sessions.
- `DSH_SOURCE_HOME`: Source directory whose config and credentials are staged into each session's isolated temporary `DSH_HOME`. Defaults to `$DSH_HOME`, then `~/.config/dsh`, then `~/.dsh`.
- `DSH_EXTRA_ARGS`: Optional extra CLI arguments as a JSON array or whitespace-separated string.

## Prerequisites

- Working `dsh` binary on your desktop session `PATH` supporting `--profile acp`.
- Valid DeepSeek provider configuration and credentials in `~/.config/dsh` or `DEEPSEEK_API_KEY`.
- Node.js 20+.
