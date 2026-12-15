---
name: dsh
description: >-
  Delegate coding, refactoring, debugging, or code-review tasks to persistent DeepSeek Harness (dsh --profile acp) sessions via the dsh_mcp bridge. Use in any Antigravity chat, subagent, workflow, or /swarm worker when offloading work to DeepSeek with multi-turn follow-ups and isolated harness state.
---

# DeepSeek Harness (`dsh`) Delegation

Use the `dsh_mcp` server (`dsh_session_create`, `dsh_prompt`, `dsh_wait`, `dsh_status`, `dsh_cancel`, `dsh_session_close`) to drive persistent `dsh --profile acp` sessions in any repository or isolated Git worktree.

## Core Session Lifecycle

1. **Confirm the target directory (`cwd`).** Pass the exact absolute path where `dsh` should operate.
2. **Start a persistent session via `dsh_session_create`:**
   - Defaults to `provider: "deepseek-official"`, `model: "deepseek-flash"` (`DeepSeek-V4.1-Flash`), and `reasoning_effort: "max"`. Override `model` (for example, `"deepseek-v4-pro"`) or `reasoning_effort` (`"off"`, `"low"`, `"high"`, `"max"`) per session when needed.
   - For editing and running tests: set `permission_mode: "auto_allow"` and `isolate_home: true`.
   - For code review, investigation, or second opinions: set `permission_mode: "read_only"`.
   - Set `label` to a short task or worker name so concurrent sessions stay identifiable in `dsh_status`.
3. **Send a concrete, self-contained prompt via `dsh_prompt`:**
   - State file scope, constraints, acceptance criteria, and any verification commands `dsh` should run.
   - For vision tasks (UI screenshots, diagrams, visual diffs), pass absolute image file paths in `images` to send them as native ACP image blocks to `DeepSeek-V4.1-Flash`.
   - Use `wait_seconds` between `45` and `120` depending on task size, or `0` to start asynchronously.
4. **Handle long turns without timing out:**
   - If `dsh_prompt` returns `current_turn.status === "running"`, call `dsh_wait` with `wait_seconds: 60` to `120` until `status` is `"completed"`, `"cancelled"`, or `"error"`.
   - Use `dsh_status` for non-blocking progress checks and `dsh_cancel` to stop a turn that goes off track.
5. **Verify and iterate in the same session:**
   - Inspect the returned `git.status_short`, `git.diff_stat`, and actual diff or test output.
   - If tests fail or review surfaces issues, send the failure output and requested fixes to the **same `session_id`** via `dsh_prompt` so `dsh` retains its prior context.
6. **Close the session when finished:**
   - Call `dsh_session_close` so the `dsh` subprocess exits and its temporary isolated `DSH_HOME` is removed.

## Parallel Agents & `/swarm` Workflows

When multiple agents or `/swarm` workers delegate to `dsh` at the same time:

- **Isolate working copies:** Give each editing agent its own Git worktree (for example, `workspace: "share"` or `"branch"` in `/swarm`) and pass that worktree's path as `cwd`. Never point two editing `dsh` sessions at the same working tree.
- **Keep `isolate_home: true`:** Each session stages config and credentials into a throwaway `/tmp` `DSH_HOME`, preventing parallel runs from clobbering `~/.config/dsh` or each other's session state.
- **Use lightweight wrapper workers when orchestrating:** In `/swarm`, workers pinned to a fast Antigravity model can drive `dsh`, run local checks, and coordinate on the board while an independent verifier audits the diffs.
- **Keep `session_id` alive until sign-off, and close before killing a worker:** Hold the session open through verification so follow-up fixes reuse the existing `dsh` context instead of restarting from scratch. Because `dsh_mcp` runs as one shared server across the swarm, killing an Antigravity worker does not automatically kill its `dsh` subprocess. Before killing a worker, either have the worker call `dsh_session_close` or have the coordinator call `dsh_status` (matching by `label` or `cwd`) and `dsh_session_close` directly—especially if a turn is actively running or the worker used `workspace: "inherit"`. As a safety net, `dsh_mcp` automatically reaps orphaned sessions whose worktree `cwd` disappears (within 30s) or whose idle TTL expires (30 minutes by default).

## Troubleshooting

- **Startup failure on `dsh_session_create`:** Read `stderr_tail` in the error output to see whether `dsh` failed to launch or authenticate. Report the exact error rather than retrying blindly.
- **Permission rejections:** Check that `permission_mode` matches the task (`auto_allow` for edits, `read_only` for inspection).
