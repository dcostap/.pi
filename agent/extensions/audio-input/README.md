# Audio input

Run `/reload` in an open Pi session. Paste a local recording path as the entire prompt, or use `@` to attach files:

```text
Answer the speaker. @"C:\Notes\voice note.wav"
Compare @first.mp3 and @second.wav
```

Pi resolves relative paths from the session's project folder. On the command line, put text before `@`. Pi treats an argument that starts with `@` as a CLI file argument.

Use WAV or MP3 for the widest support. The extension also accepts M4A, OGG and WebM. The limit is 15 MiB per file. Providers can have lower limits.

## Which model gets the recording?

- Antigravity receives audio directly when `agy` reports ACP audio support. The extension never uses Antigravity for separate transcription calls.
- For Responses, Chat Completions and Google Generative AI or Vertex, the extension checks the model's input types. Pi 1.10 lacks audio metadata, so the extension also checks OpenRouter's public model catalog. This lookup sends no recording or prompt. The extension caches the catalog for seven days.
- For other models, including Claude, the extension sends the recording to a transcription model. The active model gets the transcript. The default transcriber is the first signed-in model in Pi's scoped list that supports the format. This can use another provider and incur charges. Without a compatible model, Pi marks the recording unavailable.

To select a transcriber, add `audio` to `roles` in `~/.pi/agent/model-roles.local.json`. Keep your other roles. For example:

```json
{
  "roles": {
    "audio": { "provider": "openrouter", "model": "google/gemini-3.8-flash" }
  }
}
```

You can also select a local model that accepts audio through a supported API. An explicit role overrides catalog discovery for transcription.

## Storage and replay

Pi saves a label, the local path and a file hash in the session, not the audio bytes. Keep the original file in place. The extension checks its hash before each upload. It can resend the recording on later turns or after a model switch while the message remains in context.

The extension caches transcripts as plain text in `~/.pi/agent/audio-input/transcripts/`. Delete that folder and reload Pi to clear the cache. To retry a failed transcription, attach the file again.
