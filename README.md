# Set up this Pi profile on a new PC

Clone this repository to `~/.pi`. The clone has the Pi settings and extensions. It does not have installed tools, npm dependencies, the Whisper model, or your sign-ins.

This setup was checked with Pi 1.10.0 on Windows x64. On other platforms, check the native tools below before use.

**For agents:** Install and configure what is missing without asking. Keep tools that already work. Prefer user-level installs and use the project's lockfiles. Verify each fix. Leave credentials out of Git. Report any sign-in or OS approval that only the user can complete.

## Base setup

1. Install Git for Windows (includes Git Bash), Node.js 22.19 or later (includes npm), and [Pi](https://pi.dev/). On Windows, WinGet IDs for Git and Node are `Git.Git` and `OpenJS.NodeJS.LTS`.
2. Open Git Bash in `~/.pi`. Restore the dependencies for local extensions that have no working install:

   ```bash
   npm ci --prefix agent/extensions/audio-input --ignore-scripts --include=optional
   npm ci --prefix agent/extensions/ssh-session --ignore-scripts
   npm ci --prefix agent/extensions/web-smart-fetch --ignore-scripts
   ```

   Use `npm ls --depth=0 --prefix <extension-path>` to check an existing install. For any new local extension with a committed `package-lock.json`, use the same `npm ci` command.
3. Finish the [audio input setup](agent/extensions/audio-input/README.md#install-on-another-pc). Install an FFmpeg build with `ffmpeg`, `ffprobe`, and `ffplay`. Download the pinned Whisper model and check its SHA-256. Do not download it again if the file is valid.
4. Start Pi, or use `/reload` in an open session. Pi restores the packages listed in `agent/settings.json` at startup. These packages are separate from the local extensions installed in step 2.
5. Check `pi --version`, `node --version`, `ffmpeg -version`, `ffprobe -version`, and `ffplay -version`. Check that Pi shows no extension load errors. Type `/transcr` or `/ssh-con` and check the command suggestions. Do not submit either command for this check.

## Other tools and sign-ins

For each feature in use, install and set up what is missing:

| Feature | Setup |
| --- | --- |
| Claude provider | Install [Claude Code](https://code.claude.com/docs/en/setup) and check `claude --version`. The user signs in to Claude Code. |
| Other model providers | Use `/login` for providers that Pi supports. For Antigravity, install `agy` and have the user sign in. See the [provider guide](agent/extensions/antigravity/README.md). |
| Model roles | Set an available signed-in model with `/fast-model` for focused web fetches and summaries. Use `/compaction-model` if you want a separate model for compaction. These settings are local. |
| Everything search | On Windows, install and start [Everything](https://www.voidtools.com/). Enable its HTTP server on loopback only, port `5777`. Check that `http://localhost:5777/?json=1&search=&count=1` returns JSON. |
| Browser tools | On Windows the extension finds Chrome or Edge. For another Chromium browser, give `chrome_browser` its `executablePath`. See the [browser guide](agent/extensions/chrome-cdp/README.md). |
| SSH | Check that `ssh` and `ssh-keygen` are on `PATH`. Git for Windows includes them. The user starts each connection with `/ssh-connect`. |
| Web search and fetch | Local fetch needs no API key. For YouTube captions, put `yt-dlp` and Deno on `PATH`. See the [web fetch setup](agent/extensions/web-smart-fetch/README.md#install-deps). |
| PDF extraction | Install Poppler (`pdftotext` and `pdftoppm`) and `uv` for `uvx`, or install `markitdown[pdf]` in Python. OCR is optional. See the [PDF skill](agent/skills/pdf-deep-extraction/SKILL.md). |
| Desktop notifications | Install BurntToast for the current Windows user. See the [notification skill](agent/skills/windows-notify-user/SKILL.md). |
| Shell search | Check `rg --version` in Git Bash. If the shell cannot find it, install ripgrep (`BurntSushi.ripgrep.MSVC` on WinGet). |
| Extension tests and Claude Code integration | Install [Bun](https://bun.sh/) (`Oven-sh.Bun` on WinGet). For tests, run `bun install --frozen-lockfile` and `bash test-extensions.sh` from `~/.pi`. To use Pi from Claude Code, see the [Claude Bridge guide](agent/claude-bridge/README.md#install). |

See the [PowerShell project picker](powershell/README.md) or the [network installation guide](powershell/intranet/README.md) if you use those launchers.

## Native tools on other platforms

`apply_patch` includes a Windows x64 binary. No Rust install is needed on Windows x64. For another runtime platform or architecture, build from `~/.pi` with Cargo:

```bash
cargo build --locked --release --manifest-path agent/extensions/apply-patch/rust/Cargo.toml --bin apply_patch
```

Copy the file from `agent/extensions/apply-patch/rust/target/release/` to `agent/extensions/apply-patch/bin/<platform>-<arch>/`. Keep the name `apply_patch.exe` on Windows or `apply_patch` elsewhere. Use the platform and architecture of the Pi executable.

The recorder and Whisper also use native packages. On Windows, the pinned Whisper package ships an x64 build only. Use x64 Node.js for the worker. Confirm package support before running this profile on another platform.
