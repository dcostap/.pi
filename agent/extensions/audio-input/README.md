# Audio input

Run `/reload` in an open Pi session after installation.

## Record

Press `Ctrl+Space` in the Pi editor. A rising tone indicates that Pi started recording from the default microphone. The terminal shows the elapsed time and a live waveform above the prompt. You can switch applications while you speak. Return to the same Pi session and press `Ctrl+Space` again. A falling tone indicates that recording stopped.

Pi saves an MP3 and adds `@"path to recording.mp3"` to the end of your draft. It does not submit the draft. You can edit the text, record another clip, or remove the attachment. Pi stops each recording after 30 minutes. Stop recording before you close, reload, or replace the session. Otherwise, Pi discards the unfinished recording.

## Send audio or text

If MP3 encoding fails, Pi saves a WAV file instead. Pi shows the path and leaves files over 15 MiB out of the draft. If Pi cannot open an attachment, it restores the interactive draft. A message from Companion keeps its text and marks the missing attachment as unavailable.

- To send the recording, submit the draft with the attachment.
- To send only text, put `/transcribe ` before the draft and press Enter. Pi replaces each audio attachment with editable text. Review the draft before you submit it.
- To start with text, type `/transcribe`, press `Ctrl+Space` to record, then stop and press Enter.
- To transcribe the last recording from this session, run `/transcribe` alone.

You can also use existing files:

```text
Answer the speaker. @"C:\Notes\voice note.wav"
Compare @first.mp3 and @second.wav
/transcribe C:\Notes\voice note.wav
```

Pi resolves relative paths from the session's project folder. A recording path alone also attaches that file. For CLI prompts, put text before `@` to avoid Pi's CLI file argument syntax. Each WAV, MP3, M4A, OGG or WebM file can be up to 15 MiB. Providers can have lower limits.

## What leaves the PC

When you submit an attachment, compatible models receive the recording. Other models receive a transcript from local Whisper Large v3 Q4_K_M. Pi checks the active model on each request. Switching models alone does not start transcription. Pi can resend audio while the attachment remains in context, including after a model switch.

`/transcribe` runs locally. The `transcribe` tool also runs locally, but returns its transcript to the model that called it. Neither uses a remote transcription provider. If local transcription fails, Pi reports the error. Attach the file again to retry.

Pi checks native input support through model metadata, Antigravity's ACP capabilities, or OpenRouter's public model catalog. The catalog request sends no recording or prompt. Pi caches the catalog for seven days.

If the provider reports an unsupported audio input, retry the message. Pi uses local transcripts for later requests to that model in the session. It does not retry the request automatically. If an original file is no longer available, Pi can reuse its cached transcript.

Pi saves recordings under `~/.pi/agent/audio-input/recordings/` and plain text transcripts under `~/.pi/agent/audio-input/transcripts/whisper-q4/`. Pi does not delete these files automatically. Session references contain the path and SHA-256 hash, not audio bytes. Keep the originals for native replay.

## Install on another PC

Install Node.js and [an FFmpeg build](https://www.gyan.dev/ffmpeg/builds/) with `ffmpeg`, `ffprobe`, and `ffplay`. On Windows, use `winget install --id Gyan.FFmpeg --exact` if you need the full build. If only `ffplay` is missing, add `ffplay.exe` to a folder on `PATH` without replacing the other tools. Pi uses it for the start and stop tones. Check all three with `-version` from Pi's shell.

Run these commands in Git Bash from the `.pi` repository. Skip `npm ci` if the extension dependencies work. Skip the download if the installed model has the SHA-256 shown below.

```bash
npm ci --prefix agent/extensions/audio-input --ignore-scripts --include=optional
mkdir -p agent/audio-input
file=whisper-large-v3-Q4_K_M.gguf
curl -fL "https://huggingface.co/handy-computer/whisper-large-v3-gguf/resolve/274ad1d1cf680b7ee53cc70f78461394cd3a344b/$file" -o "agent/audio-input/$file.part" &&
echo "6fe933811cec4cd3159debc46520ecd3aac6c7e322ece2ac61fcfdab184e1fe0  agent/audio-input/$file.part" | sha256sum -c - &&
mv "agent/audio-input/$file.part" "agent/audio-input/$file"
```

Each uncached transcription starts a low-priority Node.js process. `transcribe-cpp` selects an accelerator or the CPU. The process exits after transcription to release model memory. Recording alone does not load Whisper.

Keep npm's optional packages enabled. They include the native recorder and Whisper binaries. On Windows, this Whisper version needs x64 Node.js.
