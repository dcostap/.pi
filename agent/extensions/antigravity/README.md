# Antigravity provider

This extension shows the Gemini models of your Google AI plan as pi models: `antigravity/gemini-4-neon`, `antigravity/gemini-4-hydrogen` and `antigravity/gemini-4-carbon`. It runs the Antigravity CLI (`agy`) that you installed and signed in to.

## How it works

`agy` owns each turn, and pi shows what it does.

- Each pi turn is one ACP `session/prompt` to `agy acp`. A steer is one more `session/prompt` in the running turn.
- `agy` keeps its own system prompt and its own file, search and terminal tools. pi never sends its own system prompt. pi sends only your own setup through `agy`'s prompt extension (`_meta.antigravity.systemPrompt.append`). Your setup is your context files, skills, working folder, extension sections and `--append-system-prompt` text.
- pi's other tools (subagents, Anvil, todo, fetch, browser and so on) go to `agy` as a loopback MCP server named `pi`. pi's loop runs them, so their rows and results are normal.
- An action that `agy` runs itself shows as an `agy_action` row with the real result. The tool is hidden from every model's tool list, so it changes no prompt and no cache.
- A pi tool call that runs longer than 150 s answers "still running" with a call id. `agy` then calls `await_result`, because `agy` stops waiting on an MCP call after 180 s.

## Rules it keeps

These rules follow the Antigravity terms (section 6) and the reports of bans:

- It runs the unmodified `agy` binary. It never reads or forwards your sign-in and never calls Google.
- It uses Gemini models only. If `agy` moves a conversation to another model, the bridge stops it.
- It does not use `agy` for one-off requests (summaries, compaction, titles), because the terms do not allow a "raw model proxy". Set `/compaction-model` to a model from another provider.
- It never sends a turn twice. pi retries some failed turns on its own. The bridge refuses such a retry when the turn already reached `agy`, because the first attempt may have run.
- It stops work that `agy` starts on its own between turns, such as the idle check-in of `agy` 1.5.22–1.5.24. It also closes `agy` after 10 minutes without a turn.

## Permissions

`agy` asks before some native actions. The bridge grants a one-time permission only inside a running turn that you started, in the same conversation. pi's own `bash` and `edit` tools also run without asking, so this keeps the same trust level. The bridge never grants a persistent permission ("always allow"), and it cancels every request outside a running turn.

## Sessions, branches and model switches

Each pi session has its own native `agy` conversation. Each Antigravity message stores `agy:<conversation>:<token>` as its `responseId`. When a turn ends, the bridge writes the token of its last message as the conversation's tip. The tip files are in `~/.pi/agent/antigravity/tips/`.

- **Resume:** a new turn continues the native conversation only when the branch's last Antigravity message is the tip. This works across pi restarts.
- **Rewind, fork or reload onto an older branch:** the tip does not match. The bridge starts a new conversation and gives it the branch's history as a capped handoff block.
- **Crash:** the bridge claims the tip (writes it empty) before it sends a turn. After a crash mid-turn, the next turn starts fresh.
- **Two pi processes on one session:** the claim makes the second process start fresh. The check and the claim are not one atomic step, so there is a very short race window. pi's own session file has the same single-writer limit.
- **Switch away from Antigravity:** the transcript holds real tool calls and results, so another model continues normally.
- **Switch back:** the messages that `agy` did not see go to it once, as a handoff block before your new message.
- **Compaction:** after a compaction, the link comes from the session's branch entries, and the summary goes to `agy` as a handoff.
- **Disconnect after `agy` accepted a prompt:** the turn ends with an error that says the result is uncertain. Nothing is sent again.

## Files

- `index.ts`: the provider, the `agy_action` tool, session hooks and `/agy-status`.
- `conversation.ts`: one `agy` program and native conversation per pi session. It handles open, resume, model and thinking choice, permissions and tips.
- `turn.ts`: one ACP turn mirrored into pi messages.
- `history.ts`: links and handoff text.
- `guide.ts`: the appended guide and the exported tools.
- `acp.ts`, `mcp.ts`: the ACP connection and the loopback MCP server.

Data: `~/.pi/agent/antigravity/gemini` is the `--gemini-dir` for `agy`. It keeps the bridge separate from your own `agy` setup. Your sign-in stays in the system keychain.

Settings (environment): `AGY_BRIDGE_COMMAND` (a JSON array that replaces the `agy` command), `AGY_BRIDGE_DEBUG=1` (log to `~/.pi/agent/antigravity/bridge.log`), `AGY_BRIDGE_LOG` (log file path), `AGY_BRIDGE_RELAY_MS`, `AGY_BRIDGE_IDLE_MS`, `AGY_BRIDGE_GEMINI_DIR`, `AGY_BRIDGE_TIPS_DIR`.

## Tests

The tests use a scripted fake `agy` (`test/fake-agy.mjs`) and a fake second model (`test/fixtures/fake-model.ts`). They use no quota and none of your pi setup.

```sh
node --experimental-transform-types --no-warnings test/turn.test.mjs
node --experimental-transform-types --no-warnings test/mcp.test.mjs
node test/bridge.test.mjs [name filter]
```
