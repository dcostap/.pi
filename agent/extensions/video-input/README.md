# Video input

Install FFmpeg and FFprobe on the PC. Run `/reload` in Pi. Attach a trusted local recording with `@` in the editor:

```text
Watch @"C:\Recordings\pane resize.mp4". What happens when I drag the divider at 0:12? Listen to my explanation too.
```

You can attach MP4, MOV, M4V, WebM, MKV and AVI files. Quote paths that contain spaces. Relative paths start in the session's project folder. A filename in prose does not attach a video. Audio-only WebM files use [audio input](../audio-input/README.md).

## What leaves the PC

Pi sends the filename and a random video ID. The extension does not upload the original file. It accepts media requests only for attachments in user messages in the current context. It checks the file identity, size and timestamps before each read. If you change a recording, attach it again.

With GPT-6.3 Astra on Responses or Codex, Pi requests [client-side video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding). The model can ask for metadata, timestamped frames, audio, or both. FFmpeg reads the requested interval locally. Several requests can cover the entire recording. Each model turn can incur charges. The extension does not start a separate model session.

Pi keeps native media results in memory and can resend them in later requests to the same provider. The session log stores the local path, metadata, calls and summaries, not native media bytes. After a reload, Pi can read the original again. Each read permits up to 120 seconds and 64 frames. The native media cache holds up to 48 MiB of encoded results.

If the endpoint rejects native video, Pi does not retry the turn. Retry manually for sampled images. Other image models can use `read_video` to request timestamped JPEG frames. These ordinary tool results can appear in the session log and later context. This fallback does not include sound.

## Check

Run `bun test ./agent/extensions/video-input/video.test.ts` from the repository. The tests use the installed Pi CLI, generated recordings and a local test server. They do not verify a live subscription or use a provider account.
