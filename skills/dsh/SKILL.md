---
name: dsh
description: >-
  Delegate coding, refactoring, debugging, or code-review tasks to persistent DeepSeek Harness (dsh --profile acp) sessions via the dsh_mcp bridge or dsh-ctl CLI. Use in any Antigravity chat, subagent, workflow, or /swarm, /boost, and /teamwork worker when offloading work to DeepSeek with multi-turn follow-ups and isolated harness state.
---

# DeepSeek Harness (`dsh`) Delegation

Drive persistent `dsh --profile acp` sessions in any repository or isolated Git worktree using either:

- **MCP tools (`dsh_mcp`)** in standard chats and MCP-enabled subagents: `dsh_session_create`, `dsh_prompt`, `dsh_wait`, `dsh_status`, `dsh_cancel`, `dsh_session_close`, and `dsh_dashboard`.
- **Companion CLI (`dsh-ctl`)** in `/swarm`, `/boost`, and `/teamwork` workers where Antigravity disables MCP access. Both `dsh_mcp` and `dsh-ctl` talk to the exact same shared Unix-socket daemon, so sessions created by `dsh-ctl` are visible to the parent or coordinator via `dsh_status` and `dsh_session_close`.

## Core Session Lifecycle

1. **Confirm the target directory (`cwd`).** Pass the exact absolute path where `dsh` should operate.
2. **Start a persistent session:**
   - Defaults to `provider: "deepseek-official"`, `model: "deepseek-flash"` (`DeepSeek-V4.1-Flash`), and `reasoning_effort: "max"`. Override `model`, such as `"deepseek-v4-pro"`, or `reasoning_effort` (`"off"`, `"low"`, `"high"`, `"max"`) per session when needed.
   - Use `permission_mode: "auto_allow"` for editing and test runs, or `"read_only"` for code review and inspection.
   - Set `label` to a short task or worker name so concurrent sessions stay identifiable in `dsh_status` and `dsh-ctl status`.
   - **MCP:** `dsh_session_create({ cwd, label, permission_mode: "auto_allow", isolate_home: true })`
   - **CLI:** `dsh-ctl create --cwd <path> --label <name> --permission auto_allow`
3. **Send a concrete, self-contained prompt:**
   - State file scope, constraints, acceptance criteria, and any verification commands `dsh` should run.
   - For vision tasks such as UI screenshots, diagrams, or visual diffs, pass local image paths via `images` in `dsh_prompt` or `--image <path>` in `dsh-ctl prompt`. Sessions detect `dsh --version` automatically and re-encode images over 3 MB on DSH `0.3.0+` below upstream `dsh-acp`'s base64 regex stack limit when `magick`, `convert`, `ffmpeg`, or `sips` is available.
   - **MCP:** `dsh_prompt({ session_id, prompt, wait_seconds: 90 })`
   - **CLI:** `dsh-ctl prompt <session_id> "<prompt>" --wait 90`, or pass `-` to read multi-line prompts from stdin.
4. **Handle long turns without timing out:**
   - If `current_turn.status === "running"`, call `dsh_wait` or `dsh-ctl wait <session_id> --wait 90` until `status` is `"completed"`, `"cancelled"`, or `"error"`.
   - Use `dsh_status` or `dsh-ctl status <session_id>` for non-blocking progress and `context_usage` window metrics from ACP `usage_update` notifications, `dsh_dashboard` to open the live dashboard UI in the side pane or sidebar, and `dsh_cancel` or `dsh-ctl cancel <session_id>` to stop a turn that goes off track.
5. **Verify and iterate in the same session:**
   - Inspect the returned `git.status_short`, `git.diff_stat`, and actual diff or test output.
   - If tests fail or review surfaces issues, send the failure output and requested fixes to the **same `session_id`** so `dsh` retains its prior context.
6. **Close the session when finished:**
   - Call `dsh_session_close` or `dsh-ctl close <session_id>` so the `dsh` subprocess exits and its isolated temporary `DSH_HOME` is removed.

## Multi-Agent Workflows (`/swarm`, `/boost`, `/teamwork`)

Built-in `/swarm`, `/boost`, and `/teamwork` subagents run without MCP servers, so use these patterns when orchestrating `dsh` across them:

- **Use `dsh-ctl` in workers and `dsh_mcp` or `dsh-ctl` in the parent:** Brief `/swarm`, `/boost`, and `/teamwork` workers to invoke `dsh-ctl` via `run_command`. Because `dsh-ctl` shares the same Unix-socket daemon as `dsh_mcp`, the parent or coordinator can audit all active worker sessions at any time via `dsh_status` or `dsh-ctl status`.
- **Isolate working copies and file ownership:**
  - In **`/swarm`**, spawn editing workers with `workspace: "share"` or `"branch"` and pass each worker's worktree path as `--cwd`.
  - In **`/boost`** and **`/teamwork`**, give each parallel coding subagent either its own Git worktree or strictly disjoint files/directories, pass the target directory as `--cwd`, and tag each session with `--label <role-or-task>`. Never point two editing `dsh` sessions at the same files.
- **Keep `isolate_home: true`:** Each session stages config and credentials into a throwaway `/tmp` `DSH_HOME`, preventing parallel workers across `/swarm`, `/boost`, or `/teamwork` from clobbering `~/.config/dsh` or each other's session state.
- **Relay `dsh` workers on Gemini Helium (Low) by default:** When a `/swarm`, `/boost`, or `/teamwork` worker only relays prompts, waits, and status through `dsh-ctl`, pin it to `Gemini Helium (Low)` by default to minimize coordinator-side token burn. Escalate the worker model when the worker itself performs substantive design, debugging, or verification beyond driving `dsh-ctl`.
- **Reuse `session_id` across review rounds:** Hold each session open through `/swarm` verifier checks, `/boost` critique/refinement passes, or `/teamwork` review and integration steps so follow-up fixes reuse the existing `dsh` context instead of starting cold.
- **Close sessions before killing workers or ending subagents:** Killing a `/swarm` worker or terminating a `/boost` or `/teamwork` subagent does not immediately terminate its `dsh` subprocess in the shared daemon. Have each worker run `dsh-ctl close <session_id>` before finishing, or have the parent/coordinator match by `label` or `cwd` in `dsh_status` and close the session directly—especially if a turn is actively running or the worker shared a workspace. As a safety net, the daemon automatically reaps orphaned sessions whose worktree `cwd` disappears within 30s, or whose idle TTL expires after 30 minutes by default.

## Troubleshooting

- **Startup failure on create:** Read `stderr_tail` in the error output to see whether `dsh` failed to launch or authenticate. Report the exact error rather than retrying blindly.
- **Permission rejections:** Check that `permission_mode` or `--permission` matches the task (`auto_allow` for edits, `read_only` for inspection).
