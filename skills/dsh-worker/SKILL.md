---
name: dsh-worker
description: >-
  Delegate coding, refactoring, or code-review tasks from Antigravity or /swarm workers to persistent DeepSeek Harness (dsh --profile acp) sessions via the dsh_mcp bridge. Activate when a /swarm coordinator wants workers to offload implementation to DeepSeek, or when a worker/agent is asked to run tasks through dsh with multi-turn follow-ups in an isolated Git worktree.
---

# DeepSeek Harness (`dsh`) Delegation for `/swarm`

Use the `dsh_mcp` MCP server (`dsh_session_create`, `dsh_prompt`, `dsh_wait`, `dsh_status`, `dsh_cancel`, `dsh_session_close`) to drive persistent `dsh --profile acp` sessions inside isolated worktrees.

## Coordinator Pattern (`/swarm`)

When orchestrating a `/swarm` that offloads implementation to DeepSeek:

1. **Assign disjoint slices with isolated worktrees.** Spawn each delegating worker with `workspace: "share"` or `"branch"` so every `dsh` session edits its own working copy without file collisions.
2. **Use a lightweight wrapper model for the Antigravity worker.** Pin the `/swarm` worker to a fast Antigravity model when its role is coordinating a `dsh` session, running verification, and posting updates to the shared board.
3. **Keep verification independent.** Let a separate `/swarm` verifier inspect diffs and run tests, or have the worker run local verification commands before posting done.
4. **Instruct workers to keep their `session_id` alive until sign-off.** When the verifier reports bugs or test failures, the worker sends the feedback as a follow-up prompt into the same `dsh` ACP session instead of starting over.

## Worker Lifecycle

Follow this exact sequence inside a `/swarm` worker or standalone session:

1. **Resolve your exact worktree path.** Confirm the absolute `cwd` of your assigned worktree before creating a session. Never point `dsh` at another worker's workspace or the shared main checkout unless explicitly assigned to read-only review.
2. **Create a persistent session:**
   - For implementation in an isolated worktree: call `dsh_session_create` with `cwd: "<worktree-path>"`, `label: "<worker-name>"`, `permission_mode: "auto_allow"`, and `isolate_home: true`.
   - For read-only review or codebase analysis: set `permission_mode: "read_only"`.
3. **Send a concrete, self-contained task via `dsh_prompt`:**
   - Include exact file ownership, constraints, acceptance criteria, and the verification command `dsh` should run.
   - Use `wait_seconds: 45` to `120` depending on task size.
4. **Handle long-running turns without timing out:**
   - If `dsh_prompt` returns `current_turn.status === "running"`, call `dsh_wait` repeatedly with `wait_seconds: 60` to `120` until `status` is `"completed"`, `"cancelled"`, or `"error"`.
   - Use `dsh_status` for a quick non-blocking progress check or `dsh_cancel` if `dsh` goes off track.
5. **Inspect the result and iterate in the same session:**
   - Review the returned `git.status_short`, `git.diff_stat`, and actual diff/test output in your worktree.
   - If tests fail or the `/swarm` verifier requests changes, call `dsh_prompt` on the **same `session_id`** with the exact failure output and requested fixes.
6. **Close the session when done:**
   - Always call `dsh_session_close` before finishing so the `dsh` ACP subprocess exits and its isolated temporary `DSH_HOME` is removed.

## Troubleshooting

- **Startup failure on `dsh_session_create`:** Check `stderr_tail` in the error message. If `dsh-desktop-linux-bin` is missing or `dsh` is not found, stop and report the exact stderr to the coordinator rather than retrying in a loop.
- **Permission rejections:** Verify `permission_mode` matches the task (`auto_allow` for coding, `read_only` for inspection).
- **Concurrent runs:** Keep `isolate_home: true` at all times so parallel `/swarm` workers never share or corrupt `~/.config/dsh` session state.
