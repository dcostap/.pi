# Set up this Pi profile on a new PC

Clone this repository to `~/.pi`. The clone has the Pi settings and extensions. It does not have installed tools, npm dependencies, the Whisper model, or your sign-ins.

This setup was checked with Pi 1.10.0 on Windows x64. On other platforms, check the native tools below before use.

**Project trust:** This profile sets `defaultProjectTrust` to `"always"` in [agent/settings.json](agent/settings.json). Pi can load project extensions without prompting. Change it to `"ask"` before opening untrusted repositories.

**For agents:** Install and configure what is missing without asking. Keep tools that already work. Prefer user-level installs and use the project's lockfiles. Verify each fix. Leave credentials out of Git. Report any sign-in or OS approval that only the user can complete.

## Base setup

1. Install Git for Windows (includes Git Bash), Node.js 22.19 or later (includes npm), and [Pi](https://pi.dev/). On Windows, WinGet IDs for Git and Node are `Git.Git` and `OpenJS.NodeJS.LTS`.
2. Open Git Bash in `~/.pi`. Restore the dependencies for local extensions that have no working install:

   ```bash
   npm ci --prefix agent/extensions/audio-input --ignore-scripts --include=optional
   npm ci --prefix agent/extensions/ssh-session --ignore-scripts
   npm ci --prefix agent/extensions/web-smart-fetch --ignore-scripts
   ```

   Use `npm ls --depth=0 --prefix <extension-path>` to check an existing install. Pi supplies `web-smart-fetch`'s optional `@earendil-works/*` and `typebox` peers, so npm may list them as unmet.
3. Finish the [audio input setup](agent/extensions/audio-input/README.md#install-on-another-pc). Install an FFmpeg build with `ffmpeg`, `ffprobe`, and `ffplay`. Download the pinned Whisper model and check its SHA-256. Do not download it again if the file is valid.
4. Start Pi, or use `/reload` in an open session. Pi restores the packages listed in `agent/settings.json` at startup. These packages are separate from the local extensions installed in step 2.
5. Check `pi --version`, `node --version`, `ffmpeg -version`, `ffprobe -version`, and `ffplay -version`. Check that Pi shows no extension load errors. Type `/transcr` or `/ssh-con` and check the command suggestions. Do not submit either command for this check.

## Model bridges and sign-ins

At least one provider must be signed in before a Pi agent can help with setup. This profile starts with Claude. Sign in to Claude Code, or select a different signed-in provider in Pi.

| Bridge | Setup and check |
| --- | --- |
| **Claude in Pi** | Pi installs `git:github.com/dcostap/pi-claude-bridge` from `agent/settings.json`. Install [Claude Code](https://code.claude.com/docs/en/setup) for sign-in. Check `claude --version` and `pi --offline --list-models claude-bridge`. Do not add a second copy from npm. |
| **Pi tools in Claude Code** | The separate [local Claude Code mod](agent/claude-bridge/README.md#install) uses Bun and Pi. Set its absolute path on each machine in Claude Code's settings. This mod is not needed to use Claude as a model in Pi. |
| **Antigravity in Pi** | Install the [Antigravity CLI](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) and sign in through `agy`. Open a new terminal so Pi can find it on `PATH`. Check `/agy-status` in Pi. See the [provider guide](agent/extensions/antigravity/README.md). |
| **Codex accounts in Pi** | Use `/login openai-codex` for the main account. Use `/login openai-codex-secondary` only if you use a second account. The alias is included in this clone and needs no separate Codex CLI. |

Use `/login <provider>` for other providers as needed. Model lists and version checks do not prove that a sign-in works.

After signing in, use `/fast-model` to choose a model for automatic session names, focused web fetches, and summaries. Check it with `/fast-model status`. If naming already failed in this session, run `/name_auto on` to retry after the next turn. Use `/name_auto off` to disable it for this session.

Use `/compaction-model` to choose a machine-wide compaction model. Use `/session-compaction-model` to override it for manual and automatic compaction in just this session. The choice survives reloads and resumes, not forks or clones. Use `status` to check it, `off` to restore the global setting, or `/compact-with-model` to compact once with another model. If the session model fails, Pi cancels the compaction instead of switching models.

The compaction spinner shows elapsed time and, for models selected with these commands, estimated output tokens (`↓~`). The transcript shows each recorded duration and the reported output count when available.

## Other tools

For each feature in use, install and set up what is missing:

| Feature | Setup |
| --- | --- |
| Everything search | On Windows, install and start [Everything](https://www.voidtools.com/). Enable its HTTP server on loopback only, port `5777`. Check that `http://localhost:5777/?json=1&search=&count=1` returns JSON. |
| Browser tools | On Windows the extension finds Chrome or Edge. For another Chromium browser, give `chrome_browser` its `executablePath`. See the [browser guide](agent/extensions/chrome-cdp/README.md). |
| SSH | Check that `ssh` and `ssh-keygen` are on `PATH`. Git for Windows includes them. The user starts each connection with `/ssh-connect`. |
| Web search and fetch | Local fetch needs no API key. For YouTube captions, put `yt-dlp` and Deno on `PATH`. See the [web fetch setup](agent/extensions/web-smart-fetch/README.md#install-deps). |
| PDF extraction | Install Poppler (`pdftotext` and `pdftoppm`) and `uv` for `uvx`, or install `markitdown[pdf]` in Python. OCR is optional. See the [PDF skill](agent/skills/pdf-deep-extraction/SKILL.md). |
| Desktop notifications | Install BurntToast for the current Windows user. See the [notification skill](agent/skills/windows-notify-user/SKILL.md). |
| Shell search | Check `rg --version` in Git Bash. If the shell cannot find it, install ripgrep (`BurntSushi.ripgrep.MSVC` on WinGet). |
| Extension tests | Install [Bun](https://bun.sh/) (`Oven-sh.Bun` on WinGet). Run `bun install --frozen-lockfile` and `bash test-extensions.sh` from `~/.pi`. |

See the [PowerShell project picker](powershell/README.md) or the [network installation guide](powershell/intranet/README.md) if you use those launchers.

## Native tools on other platforms

`apply_patch` includes a Windows x64 binary. No Rust install is needed on Windows x64. For another runtime platform or architecture, build from `~/.pi` with Cargo:

```bash
cargo build --locked --release --manifest-path agent/extensions/apply-patch/rust/Cargo.toml --bin apply_patch
```

Copy the file from `agent/extensions/apply-patch/rust/target/release/` to `agent/extensions/apply-patch/bin/<platform>-<arch>/`. Keep the name `apply_patch.exe` on Windows or `apply_patch` elsewhere. Use the platform and architecture of the Pi executable.

The recorder and Whisper also use native packages. On Windows, the pinned Whisper package ships an x64 build only. Use x64 Node.js for the worker. Confirm package support before running this profile on another platform.
