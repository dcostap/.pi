# Video input

Install FFmpeg and FFprobe on the PC. Run `/reload` in Pi. Attach a trusted local recording with `@` in the editor:

```text
Watch @"C:\Recordings\pane resize.mp4". What happens when I drag the divider at 0:12?
```

Put `@` before the opening quote. The editor highlights the reference and shows 🎬 Video, 🎧 Audio or 📎 WebM above the prompt. Pi checks the file when you send the message. WebM can contain video or only audio.

You can attach MP4, MOV, M4V, WebM, MKV and AVI files. Quote paths that contain spaces. Relative paths start in the session's project folder. A filename in prose does not attach a video. Audio-only WebM files use [audio input](../audio-input/README.md).

## What leaves the PC

Pi sends the filename and a random video ID. The extension does not upload the original file. It accepts media requests only for attachments in user messages in the current context. It checks the file identity, size and timestamps before each read. If you change a recording, attach it again.

Codex does not accept the native `video_read` tool. On Codex and other image models, Pi offers `read_video` from the first request. The model can request metadata and timestamped JPEG frames. These ordinary tool results can appear in the session log and later context. This mode does not include sound.

With GPT-6.3 Astra on the OpenAI Responses API, Pi requests [client-side video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding). The model can ask for metadata, timestamped frames, audio, or both. If the endpoint rejects native video, retry manually for sampled images. Pi does not retry the turn automatically.

FFmpeg reads the requested interval locally. Requests can cover the entire recording. Pi sets no duration, sampling rate or frame count limit. Large reads can consume substantial memory and model context. Each model turn can incur charges.

Pi keeps native media results in memory and can resend them to the same provider. To fit OpenAI's request limits, Pi gives newer reads priority and replaces omitted media with a note. The session log stores the local path, metadata, calls and summaries, not native media bytes. After a reload, Pi can read the original again.

## Check

Run `bun test ./agent/extensions/video-input/video.test.ts` from the repository. The tests use the installed Pi CLI, generated recordings and a local test server. They do not verify a live subscription or use a provider account.
