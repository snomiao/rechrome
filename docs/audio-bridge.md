# Virtual microphone, capture, and PCM streaming

`rech audio` provides an origin-pinned virtual microphone and silent audio output capture for a browser tab, plus bounded full-duplex raw PCM streaming.

All `rech audio` commands require a trusted **management connection**. Scoped listeners and share links remain refused even when page `eval` is enabled, and audio commands never upgrade a restricted link to management access. Both the CLI and the daemon must run a matching version (updating the daemon needs its normal restart, not restarting Chrome or reloading the extension). The bridge does not create API keys, change service billing, or start a paid model call automatically.

## Virtual microphone and silent audio capture

Install the bridge **before** starting the page's call:

```bash
rech open about:blank
rech audio install https://voice.example.com/
# Select the service's project/key and start its call in the page when ready.
rech audio capture start
rech audio feed ./fixture.wav
rech audio drain --dir ./captured-audio
rech audio stop --dir ./captured-audio
```

### Session and origin rules

- Keep the same worktree, profile, session, and `--dir` across every command in a run.
- A named `--isolate=audio-test` session works; bare `--isolate` picks a new session on every command and is refused.
- `rech audio install <url>` accepts only `https:` URLs or loopback `http:` URLs (`localhost`, `127.0.0.1`, `[::1]`) with no userinfo.
- `install` navigates the selected tab and pins its origin and bridge generation, so a later navigation or reinstall cannot silently redirect a `feed`. Pass `--capture` to start capturing immediately.

### Input and capture limits

- **WAV input (`rech audio feed`)**: regular PCM WAV only — 16-bit integer or 32-bit float, mono or stereo (`1`–`2` channels), `8`–`96 kHz`, at most **2 MiB** and **30 seconds**. Queued input is capped at 30 seconds. The virtual stream never falls back to a physical microphone.
- **Capture (`--capture` / `rech audio capture start`)**: opt-in, lasts at most **60 seconds** (`--max-seconds 1..60`, default `60`), buffers at most **2 MiB**, and tracks up to **16** streams. Drain regularly.
- **Coverage**: newly connected Web Audio output and explicitly played HTML audio are routed to silent capture sinks. Already-connected graphs and parser-native autoplay are not guaranteed to be covered (`rech audio status` reports detected unsupported codes). Protected/EME media is refused.
- **Stopping (`rech audio stop`)**: waits for final recorder events, saves any remaining fragments, and closes the microphone and output guards. To run again, stop and drain first, then install a new bridge generation. This is a bounded diagnostic bridge, not an indefinite call recorder.

### Files, privacy, and retries

- WAV bytes travel in the request body and over the local session socket, never in command arguments or daemon logs.
- Capture bytes return in a separate response field; the CLI prints only status and local paths.
- `drain --dir` and `stop --dir` write inside a per-bridge subfolder (`0700`) containing ordered `s-N.webm` files and `manifest.json` (mode `0600` on POSIX). Fragments of one stream are concatenated rather than saved as standalone clips.
- Saving is retryable via per-batch receipts: the daemon keeps a drained batch until a durable local write is acknowledged. Keep the same `--dir` when retrying.

## Full-duplex PCM pipes

`rech audio stream` sends and receives continuous raw `s16le` PCM concurrently after `rech audio install <url>` (no WAV-file feed or manual drain in this path):

```bash
ffmpeg -i fixture.wav -f s16le -ar 16000 -ac 1 pipe:1 | \
  rech audio stream --source ffmpeg --destination browser-live --rate 16000 --channels 1 \
  | ffmpeg -f s16le -ar 16000 -ac 1 -i pipe:0 response.wav
```

- `--source` and `--destination` are required and must differ; `--rate` is `16000` (default) or `48000`; `--channels` is `1` (default) or `2`.
- `stdout` carries raw PCM only; metadata and errors go to `stderr`. Input EOF half-closes input while output keeps running until cancelled (Ctrl-C or `rech audio stream stop`), the page closes/navigates, or the duration limit ends.
- Duration is bounded: **60 seconds** by default, `--max-seconds 1..300`. Slow consumers and navigation fail closed. Browser output routes to silent capture sinks; mute at the browser level independently for unsupported graphs.
- For same-machine web clients, `rech audio stream ticket --source <id> --destination <id> --client-origin <origin> --ticket-file <path>` writes a private (`0600`), one-use, 30-second, Origin-bound ticket without handing out the management key. Remote or mobile clients need a separately authorized trusted WSS gateway.

See [PCM duplex v1 contract](audio-duplex.md) for the wire protocol, backpressure windows, and mix-minus routing rules.

## Isolated browser smoke check

Run the isolated check with generated tones and muted throwaway Chromium (never touches your real Chrome or daemon):

```bash
RECH_AUDIO_PLAYWRIGHT=/path/to/playwright-core/index.mjs \
RECH_AUDIO_CHROME=/path/to/chromium \
RECH_AUDIO_SMOKE_HTML=1 bun scripts/audio-bridge-smoke.ts
```

Optional: `RECH_AUDIO_SMOKE_OUT` changes the artifact directory (default `/private/tmp/rechrome-audio-smoke`).
