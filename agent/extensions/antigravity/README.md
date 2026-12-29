# Antigravity provider

This extension shows the newest Gemini Neon and Hydrogen of your Google AI plan as pi models, by Google's names: for example `antigravity/gemini-4-neon` ("Gemini 4 Neon") and `antigravity/gemini-4-hydrogen`. It runs the Antigravity CLI (`agy`) that you installed and signed in to.

## Models and updates

- pi lists the newest `gemini-<version>-neon` and `gemini-<version>-hydrogen` from the last model list that `agy` reported (`gemini-4-…` before the first one). When `agy` reports a new list, pi shows the new versions at once, without a restart. Only exact names count: `gemini-5-neon-preview` or an orchestrator model is never listed.
- A turn runs the model it names. If `agy` no longer offers that version, the turn runs the newest of the same family, so a Gemini release never breaks a session. If the newest version is not clear, or the family is gone, the turn fails before anything is sent.
- To keep both models in your model cycle across versions, use the pattern `antigravity/*` in `enabledModels`.
- Before each prompt, the bridge confirms that `agy` runs the exact model it chose. If a resumed conversation does not report the models on offer, the bridge uses the last list `agy` reported (`~/.pi/agent/antigravity/tips/catalog.json`). Then it runs the newest model of that saved list. A newer model that came with an `agy` update is used once a new conversation reports it. The check before the prompt shows only that `agy` accepted the chosen model, not that no newer one exists.
- pi offers only the medium and high thinking levels. If `agy` does not offer the chosen level for the model, the turn uses the nearest lower one.
- `agy` updates itself. If it stops at start (for example because it wants an update or a new sign-in), the error tells you to run `agy` in a terminal, or `agy update`.
- `/agy-status` shows the `agy` path and version.

## How it works

`agy` owns each turn, and pi shows what it does.

- Each pi turn is one ACP `session/prompt` to `agy acp`. A steer is one more `session/prompt` in the running turn.
- `agy` keeps its own system prompt and its own file, search and terminal tools. pi never sends its own system prompt. pi sends only your own setup through `agy`'s prompt extension (`_meta.antigravity.systemPrompt.append`). Your setup is your context files, skills, working folder, extension sections and `--append-system-prompt` text.
- pi's other tools (subagents, Anvil, todo, fetch, browser and so on) go to `agy` as a loopback MCP server named `pi`. pi's loop runs them, so their rows and results are normal.
- An action that `agy` runs itself shows as an `agy_action` row with the real result. The tool is hidden from every model's tool list, so it changes no prompt and no cache. With the `tool-rows` extension, each action shows as the pi tool that does the same job: a command as `powershell` (on Windows) or `bash`, with `agy`'s one-line summary of the command over the command itself, and file reads, edits, writes and searches as `read`, `edit`, `write` and `grep`. `agy`'s status checks of its own background tasks show no row.
- A quota error from Google (`RESOURCE_EXHAUSTED`, code 429) shows as a clear "quota exceeded" error. pi does not retry it.
- Any other failed model request (`agy` ends its text with `⚠ NOT_FOUND (code 404): …`, for example) ends the turn as an error that names the status, also when `agy` reports usage. pi does not retry it. Your next message continues the same conversation.
- A pi tool call that runs longer than 150 s answers "still running" with a call id. `agy` then calls `await_result`, because `agy` stops waiting on an MCP call after 180 s.

## Steps

Gemini keeps a checklist with `agy`'s native `update_steps` tool. Each call sends the full list again, with each step `pending`, `in_progress` or `done`.

- While an Antigravity model is selected, a widget above the editor shows the branch's latest unfinished checklist. Switching providers hides it. Switching back, rewinding or resuming restores the current branch's list unless every step is done.
- With the `tool-rows` extension, each call shows as one `steps` row with the progress and the current step, for example `steps 2/6 Split hot and cold stage Entry fields`.
- The bridge sends the progress as a `todo:status` event. So the parent of a Gemini subagent sees its current step, as with the `todo` extension.

## Timers

`agy`'s `schedule` tool sets a timer that runs in the background. The model then ends its turn, and the timer wakes it later. Over ACP, `agy` keeps the prompt open until the timer fires and sends no event when the model stops.

- The timer row in pi ends at once ("Timer requested: 7 min"). This confirms the request, not the result. If `agy` reports a timer failure, the bridge shows a warning in the UI.
- After the model emits content and ends its step (`usage_update`), the bridge waits for 1.5 s of silence. If only timers remain, the pi turn ends. The `agy` prompt stays open. A tool result alone does not count as a reply.
- A new message on the same branch and setup goes to `agy` as a steer, so the timers stay. A rewind or setup change stops the old turn. Another pi process cannot resume the prompt while it waits.
- When `agy` works again on its own (the timer fired), pi starts a turn with the message "Antigravity timer fired: …" and shows the work there. This message never goes to `agy`.
- Esc during a turn cancels it in `agy`, and `agy` then deletes every timer. A model switch does the same.
- A cron with `IsDaemon` can fire after `agy` ended the prompt. That is work outside a turn, which the bridge stops (see below).

## Rules it keeps

These rules come from our reading of the [Antigravity terms](https://antigravity.google/terms) (section 6, as of 2026-12-05) and from public reports of bans. Google has not reviewed or approved this extension, so the rules lower the risk but cannot remove it.

- It runs the unmodified `agy` binary. It never reads or forwards your sign-in and never calls Google. `agy` starts without Google, Gemini or gcloud variables and without variables named like an OAuth token, so it uses only your own sign-in. Other variables stay, so `agy`'s terminal finds your tools.
- It uses Gemini models only. If `agy` moves a running turn to any model other than the one you chose (another Gemini model too), the bridge stops the turn.
- It does not use `agy` for one-off requests (summaries, compaction, titles). The terms do not allow use of the harness as a "raw model proxy" or "inference backend". The bridge accepts only the call that pi's agent loop prepared for an Antigravity model, once. It knows that call by its last message, so another request with the same session id cannot use it. To compact, switch to a model from another provider.
- It never sends a message twice. Each `agy` turn needs a new user message. pi retries some failed turns on its own, also after a tool result. The bridge refuses these retries, because the first attempt may have run. The bridge records each message on disk before it sends it. After a crash, a message that already reached `agy` goes back only as history, marked with an unknown result. This also applies when the crash came after the turn's tool calls.
- It needs the hidden `agy_action` tool. If it is not active (for example with `--tools`), the turn fails before anything is sent.
- Extensions see each request in `before_provider_request`, steers too, and may replace the prompt blocks. The bridge accepts complete text and image blocks. It also accepts audio blocks when `agy` reports audio support (`supportsAudio: true`). An invalid replacement stops the turn before the bridge sends anything. `provider_stream_event` observers see each `agy` event before pi shows its result.
- It stops work that `agy` starts on its own between turns, such as the idle check-in of `agy` 1.5.22–1.5.24. A timer that the model set in a turn is not such work: see Timers. The bridge also closes `agy` after 10 minutes without a turn, but not while a turn waits on a timer.

## Permissions

`agy` asks before some native actions. The bridge grants a one-time permission only inside a running turn that you started, in the same conversation. It never grants a persistent permission ("always allow"). It cancels every request when `agy` works on no prompt, also while pi still shows the end of the last answer.

Limit: native `agy` actions (file edits, terminal commands, searches) run under `agy`'s own rules, not pi's. pi extensions that check or block pi tools (for example a `tool_call` hook that blocks some `bash` commands, or a sandbox) do not see these actions. pi shows them only as `agy_action` rows after they start. Do not use this provider where pi's tool gates must apply. pi tools that `agy` calls over MCP still go through pi's normal tool path.

## Sessions, branches and model switches

Each pi session has its own native `agy` conversation. Each Antigravity message stores `agy:<conversation>:<token>` as its `responseId`. When a turn ends, the bridge writes the token of its last message, and the identity of the instructions, as the conversation's tip. The tip files are in `~/.pi/agent/antigravity/tips/`.

The guide omits Pi's own sections (`preamble`, `tools`, `rules`, `docs`, `model`, `cwd`). A test starts a bare Pi and checks that none of its sections reach `agy`. The bridge also omits instructions without a section name because it cannot identify their source.

- **Resume:** a new turn continues the native conversation only when the branch's last Antigravity message is the tip and the instructions are the same. This works across pi restarts.
- **Changed instructions or folder:** a live check showed that `agy` keeps a conversation's earlier appended guide after a resume, next to the new one. So when the guide or the working folder changes (an extension section goes away, for example), the bridge starts a new conversation with the branch's history. The tip file stores the identity of the instructions, so this also works after a pi restart. A change of tools alone resumes, because `agy` replaces the tool list on resume.
- **Rewind, fork or reload onto an older branch:** the tip does not match. The bridge starts a new conversation and gives it the branch's history as a bounded handoff block (default 320,000 characters). When history fits, user and assistant prose go in full while tool arguments and results stay bounded. When history exceeds the budget, the bridge shrinks tool outputs first, then clips long prose, then drops oldest unpinned messages while keeping Pi compaction/branch summaries, crash-recovery notes, the first user request on uncompacted fresh handoffs, and the newest turns. If the bridge clips prose or omits messages, it notifies you in Pi.
- **Crash:** the bridge claims the tip (writes it empty) before it sends a turn. After a crash mid-turn, the next turn starts fresh.
- **Abort, then a new message:** the bridge waits for `agy` to stop the old prompt (up to 12 seconds), else it restarts `agy`. So the new message never joins the stopped turn.
- **Two pi processes on one session:** the claim makes the second process start fresh. The check and the claim are not one atomic step, so there is a very short race window. pi's own session file has the same single-writer limit.
- **Switch away from Antigravity:** the transcript holds real tool calls and results, so another model continues normally. A switch during a turn (to any other model) stops the turn in `agy` too.
- **Switch back:** the messages that `agy` did not see go to it once, as a handoff block before your new message.
- **Compaction:** compaction with an Antigravity model fails at once with a clear error and changes nothing. Use `/compact-with-model`, set `/compaction-model` once, or switch to another provider to compact. If the compaction keeps the last Antigravity answer, the native conversation goes on. If it removed every Antigravity answer, the next turn starts a new conversation from the compacted context and keeps the summary intact.
- **Disconnect after `agy` accepted a prompt:** the turn ends with an error that says the result is uncertain. Nothing is sent again.

## Files

- `index.ts`: the provider, the `agy_action` tool, session hooks and `/agy-status`.
- `conversation.ts`: one `agy` program and native conversation per pi session. It handles open, resume, model and thinking choice, permissions and tips.
- `turn.ts`: one ACP turn mirrored into pi messages.
- `history.ts`: links and handoff text.
- `guide.ts`: the appended guide and the exported tools.
- `acp.ts`, `mcp.ts`: the ACP connection and the loopback MCP server.
- `settings.ts`: copies your `agy` settings into the bridge's data folder.
- `models.ts`: the two pi models and the choice of the newest Gemini version.
- `steps.ts`: the step list widget.

Data: `~/.pi/agent/antigravity/gemini` is the `--gemini-dir` for `agy`. It keeps the bridge separate from your own `agy` setup (your MCP servers and plugins do not load). Your sign-in stays in the system keychain.

Before each start, the bridge copies four settings from your own `agy` config (`~/.gemini/config/config.json`) into that folder: `permissionPreset`, `autoExecutionPolicy`, `nonWorkspaceFileAccessPolicy` and `enableTerminalSandbox`. So `agy` in pi decides when to ask, whether to sandbox commands and whether to read files outside the workspace as you set it in the Antigravity app, on every computer. A setting that is not in your config, or a deleted config, returns to `agy`'s default. `settings.ts` does this. When `agy` still asks, the bridge answers by the rule under Permissions, without showing you the question. This is not the same as a confirmation in the app.

Settings (environment): `AGY_BRIDGE_USER_CONFIG` (the `agy` config to copy settings from), `AGY_BRIDGE_COMMAND` (a JSON array that replaces the `agy` command), `AGY_BRIDGE_DEBUG=1` (log to `~/.pi/agent/antigravity/bridge.log`), `AGY_BRIDGE_LOG` (log file path), `AGY_BRIDGE_RELAY_MS`, `AGY_BRIDGE_IDLE_MS`, `AGY_BRIDGE_QUIET_MS` (the quiet time before a turn that waits on a timer parks), `AGY_BRIDGE_HANDOFF_CHARS` (character budget for the history handoff block, default 320,000), `AGY_BRIDGE_GEMINI_DIR`, `AGY_BRIDGE_TIPS_DIR`.

## Tests

The tests use a scripted fake `agy` (`test/fake-agy.mjs`) and a fake second model (`test/fixtures/fake-model.ts`). They use no quota and none of your pi setup.

```sh
node --experimental-transform-types --no-warnings test/history.test.mjs
node --experimental-transform-types --no-warnings test/turn.test.mjs
node --experimental-transform-types --no-warnings test/mcp.test.mjs
node --experimental-transform-types --no-warnings test/settings.test.mjs
node --experimental-transform-types --no-warnings test/models.test.mjs
node --experimental-transform-types --no-warnings test/steps.test.mjs
node test/bridge.test.mjs [name filter]
```
