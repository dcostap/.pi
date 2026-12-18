# Set up this Pi profile on a new PC

Clone this repository to `~/.pi`. The clone has the Pi settings and extensions. It does not have installed tools, npm dependencies, the Whisper model, or your sign-ins.

**For agents:** Install and configure what is missing without asking. Keep tools that already work. Prefer user-level installs and use the project's lockfiles. Verify each fix. Leave credentials out of Git. Report any sign-in or OS approval that only the user can complete.

## Base setup

1. Install Git for Windows (includes Git Bash), Node.js 22.19 or later (includes npm), and [Pi](https://pi.dev/). On Windows, WinGet IDs for Git and Node are `Git.Git` and `OpenJS.NodeJS.LTS`.
2. Open Git Bash in `~/.pi`. Restore the dependencies for local extensions that have no working install:

   ```bash
   npm ci --prefix agent/extensions/audio-input --ignore-scripts
   npm ci --prefix agent/extensions/ssh-session --ignore-scripts
   npm ci --prefix agent/extensions/web-smart-fetch --ignore-scripts
   ```

   Use `npm ls --depth=0 --prefix <extension-path>` to check an existing install. For any new local extension with a committed `package-lock.json`, use the same `npm ci` command.
3. Finish the [audio input setup](agent/extensions/audio-input/README.md#install-on-another-pc). Install an FFmpeg build with `ffmpeg`, `ffprobe`, and `ffplay`. Download the pinned Whisper model and check its SHA-256. Do not download it again if the file is valid.
4. Start Pi, or use `/reload` in an open session. Pi restores the packages listed in `agent/settings.json` at startup. These packages are separate from the local extensions installed in step 2.
5. Check `pi --version`, `node --version`, `ffmpeg -version`, `ffprobe -version`, and `ffplay -version`. Check that Pi shows no extension load errors. These checks do not need a recording or a transcription.

## Other tools and sign-ins

For each feature in use, install and set up what is missing:

| Feature | Setup |
| --- | --- |
| Claude provider | Install [Claude Code](https://code.claude.com/docs/en/setup) and check `claude --version`. The user signs in to Claude Code. |
| Other model providers | Use `/login` for providers that Pi supports. For Antigravity, install `agy` and have the user sign in. See the [provider guide](agent/extensions/antigravity/README.md). |
| Everything search | On Windows, install and start [Everything](https://www.voidtools.com/). Enable its HTTP server on loopback only, port `5777`. Check that `http://localhost:5777/?json=1&search=&count=1` returns JSON. |
| Browser tools | Use the installed Edge, Chrome, or Chromium. Install one if none is available. See the [browser guide](agent/extensions/chrome-cdp/README.md). |
| SSH | Check that `ssh` and `ssh-keygen` are on `PATH`. Git for Windows includes them. The user starts each connection with `/ssh-connect`. |
| Web search and fetch | Local fetch needs no API key. For Firecrawl, see the [configuration guide](agent/extensions/web-smart-fetch/README.md#config). |
| PDF extraction and desktop notifications | See the [PDF skill](agent/skills/pdf-deep-extraction/SKILL.md) for Poppler and MarkItDown. See the [notification skill](agent/skills/windows-notify-user/SKILL.md) for BurntToast. |
| Extension tests and Claude Code integration | Install [Bun](https://bun.sh/) (`Oven-sh.Bun` on WinGet). For tests, run `bun install --frozen-lockfile` and `bash test-extensions.sh` from `~/.pi`. To use Pi from Claude Code, see the [Claude Bridge guide](agent/claude-bridge/README.md#install). |
