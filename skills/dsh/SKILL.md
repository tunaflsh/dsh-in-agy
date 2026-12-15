---
name: dsh
description: >-
  Delegate coding, refactoring, debugging, or code-review tasks to persistent DeepSeek Harness (dsh --profile acp) sessions via the dsh_mcp bridge or dsh-ctl CLI. Use in any Antigravity chat, subagent, workflow, or /swarm worker when offloading work to DeepSeek with multi-turn follow-ups and isolated harness state.
---

# DeepSeek Harness (`dsh`) Delegation

Drive persistent `dsh --profile acp` sessions in any repository or isolated Git worktree using either:

- **MCP tools (`dsh_mcp`)** in standard chats and MCP-enabled subagents: `dsh_session_create`, `dsh_prompt`, `dsh_wait`, `dsh_status`, `dsh_cancel`, `dsh_session_close`.
- **Companion CLI (`dsh-ctl`)** in `/swarm`, `/boost`, and `/teamwork` workers where Antigravity disables MCP access. Both `dsh_mcp` and `dsh-ctl` talk to the exact same shared Unix-socket daemon, so sessions created by `dsh-ctl` are visible to the coordinator's `dsh_status` and `dsh_session_close`.

## Core Session Lifecycle

1. **Confirm the target directory (`cwd`).** Pass the exact absolute path where `dsh` should operate.
2. **Start a persistent session:**
   - Defaults to `provider: "deepseek-official"`, `model: "deepseek-flash"` (`DeepSeek-V4.1-Flash`), and `reasoning_effort: "max"`. Override `model` (for example, `"deepseek-v4-pro"`) or `reasoning_effort` (`"off"`, `"low"`, `"high"`, `"max"`) per session when needed.
   - Use `permission_mode: "auto_allow"` for editing and test runs, or `"read_only"` for code review and inspection.
   - Set `label` to a short task or worker name so concurrent sessions stay identifiable in `dsh_status` / `dsh-ctl status`.
   - **MCP:** `dsh_session_create({ cwd, label, permission_mode: "auto_allow", isolate_home: true })`
   - **CLI:** `dsh-ctl create --cwd <path> --label <name> --permission auto_allow`
3. **Send a concrete, self-contained prompt:**
   - State file scope, constraints, acceptance criteria, and any verification commands `dsh` should run.
   - For vision tasks (UI screenshots, diagrams, visual diffs), pass local image paths via `images` in `dsh_prompt` or `--image <path>` in `dsh-ctl prompt`.
   - **MCP:** `dsh_prompt({ session_id, prompt, wait_seconds: 90 })`
   - **CLI:** `dsh-ctl prompt <session_id> "<prompt>" --wait 90` (or pass `-` to read multi-line prompts from stdin)
4. **Handle long turns without timing out:**
   - If `current_turn.status === "running"`, call `dsh_wait` or `dsh-ctl wait <session_id> --wait 90` until `status` is `"completed"`, `"cancelled"`, or `"error"`.
   - Use `dsh_status` / `dsh-ctl status <session_id>` for non-blocking progress and `dsh_cancel` / `dsh-ctl cancel <session_id>` to stop a turn that goes off track.
5. **Verify and iterate in the same session:**
   - Inspect the returned `git.status_short`, `git.diff_stat`, and actual diff or test output.
   - If tests fail or review surfaces issues, send the failure output and requested fixes to the **same `session_id`** so `dsh` retains its prior context.
6. **Close the session when finished:**
   - Call `dsh_session_close` or `dsh-ctl close <session_id>` so the `dsh` subprocess exits and its isolated temporary `DSH_HOME` is removed.

## Parallel Agents & `/swarm` Workflows

When multiple agents or `/swarm` workers delegate to `dsh` at the same time:

- **Use `dsh-ctl` inside `/swarm`, `/boost`, and `/teamwork` workers:** Built-in orchestration workers run without MCP servers, so brief them to invoke `dsh-ctl` via `run_command`.
- **Isolate working copies:** Give each editing agent its own Git worktree (for example, `workspace: "share"` or `"branch"` in `/swarm`) and pass that worktree's path as `--cwd`. Never point two editing `dsh` sessions at the same working tree.
- **Keep `isolate_home: true`:** Each session stages config and credentials into a throwaway `/tmp` `DSH_HOME`, preventing parallel runs from clobbering `~/.config/dsh` or each other's session state.
- **Keep `session_id` alive until sign-off, and close before killing a worker:** Hold the session open through verification so follow-up fixes reuse the existing `dsh` context. Because sessions live in the shared daemon, killing an Antigravity worker does not immediately kill its `dsh` subprocess. Before killing a worker, either have the worker run `dsh-ctl close <session_id>` or have the coordinator run `dsh_status` / `dsh-ctl status` and close the matching session directly. As a safety net, the daemon automatically reaps orphaned sessions whose worktree `cwd` disappears (within 30s) or whose idle TTL expires (30 minutes by default).

## Troubleshooting

- **Startup failure on create:** Read `stderr_tail` in the error output to see whether `dsh` failed to launch or authenticate. Report the exact error rather than retrying blindly.
- **Permission rejections:** Check that `permission_mode` / `--permission` matches the task (`auto_allow` for edits, `read_only` for inspection).
