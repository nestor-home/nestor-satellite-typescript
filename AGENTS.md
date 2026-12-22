# AGENTS.md

`@nestor-home/satellite` is the TypeScript SDK for Nestor satellite drivers, in browsers and in
Node. This file is for coding agents: read it before changing anything.

## Commands

```bash
pnpm install                                # also installs the pre-push hook (lefthook.yml: Biome, typecheck)
pnpm lint && pnpm typecheck && pnpm test   # all three must pass; CI runs them on Node 22, 24 and 26
pnpm package:check                          # build, publint, attw
pnpm conformance                            # build, then the published server's suite (needs uvx)
NESTOR_CONFORMANCE_FROM='../nestor[voice,media]' pnpm conformance   # the same against a local server
pnpm format                                 # Biome writes the fixes
```

Dependencies are pinned to exact versions (`pnpm add -E`); commit `pnpm-lock.yaml`. Test files run in a
random order (the seed is printed; `pnpm test --sequence.seed=<seed>` replays one).

## Layout

```text
src/              the core: runs anywhere, imports no platform API and no WebRTC
├── protocol.ts   values of nestor.satellite/1: Device, Capability, Manifest, pairing methods, Behavior…
├── codes.ts      enrollment codes (Crockford base32) and pairing URIs (nestor+http://…/?code=…)
├── wire.ts       the JSON envelope and the pairing bodies: what the satellite sends, strict parsing of the core's
├── dispatch.ts   intents to the Body, the text display and the other handlers, acks, welcome
├── body.ts       Body: what a driver implements to carry out intents, engaged (Use) and acknowledge
├── engaged.ts    Engagement: what occupies the device (voice, conversation, call, live, snapshot, tool), told as one set
├── tools.ts      Tool and DeviceTools: the device's own tools, each call checked, timed out and answered
├── volume.ts     Volume: the SDK's own `volume` tool on a device with a speaker, its level kept in the TokenStore
├── metaschema.ts The JSON Schema 2020-12 meta-schema (BSD-3-Clause), that every tool's schema is checked against
├── pairing.ts    Pairing: enrollment code or device code, enroll while pending, refusals (kept hashed), 429 (fetch)
├── i18n.ts       Messages: every sentence for people, through Fluent; locales.ts holds en and fr
├── tokens.ts     TokenStore (token, refused codes' hashes, volume), MemoryTokenStore, LocalStorageTokenStore
├── link.ts       the link's WebSocket (the platform's), its URL and close codes
├── time.ts       sleep (cut short by a signal) and Backoff, the growing delay between attempts
├── update.ts     Updater: what a device that updates its own software provides; reports and installs (U1-U3)
├── audio.ts      the Voice / Peer / Gate ports: the microphone heard for the satellite's life through the
│                 gate, WebRTC audio offered once welcomed with audio allowed and `welcome.voice`;
│                 VoiceHold, the voice that steps aside during a call
├── wake.ts       WakeGate: rules W1 to W6 of waking, between the microphone and the audio connection;
│                 WakeWord and VoiceActivity ports, wakeWords (engines by model format)
├── media.ts      Camera port, MediaSessions: rules M1 to M6 of watching and calling (loaded once welcomed,
│                 only by a device with a camera or a voice)
├── satellite.ts  Satellite: pairing, the link (hello/welcome, reconnection), text, observations, audio, the
│                 household's wake word (W7: welcome.wake, intent.wake_word, its model checked), QrScanner port
├── voice/        @nestor-home/satellite/voice: browserVoice (getUserMedia, an <audio> element), W3cPeer over
│                 any RTCPeerConnection (the gate in an AudioWorklet), BundledVoice (the device code,
│                 "Nestor cannot be reached" and the acknowledgement's sounds, from the clips),
│                 webAudioSpeaker, browserSpeech
├── video/        @nestor-home/satellite/video: browserCamera (getUserMedia), patternCamera (a canvas),
│                 browsers only; stills as JPEG through a canvas
├── node/         @nestor-home/satellite/node: nodeVoice (@roamhq/wrtc), PCM audio (and sinkSpeaker),
│                 FileTokenStore, env.ts (NESTOR_PAIRING_URI, NESTOR_PAIRING_CODE, LANG), the CLI
├── keywords/     @nestor-home/satellite/keywords: keywordWakeWord, the household's word spotted by sherpa-onnx's
│                 WebAssembly build for Node (optional peer), and sileroVad (vad.ts), each model downloaded once
│                 and checked
└── qr/           @nestor-home/satellite/qr: cameraQrScanner, browsers only (zxing-wasm, optional peer)
schemas/          JSON Schemas copied from the server (do not edit by hand)
voice/            the bundled voice's clips, copied from nestor-satellite-python (do not edit by hand)
examples/browser/ a tab as a satellite (Vite)
scripts/          browser-satellite.mjs (a headless Chromium tab as a satellite, for conformance)
test/             behaviour tests against a fake core (local HTTP and WebSocket, in-process WebRTC)
```

## Rules

1. **The main entry point stays platform-free and needs no WebRTC.** Nothing it loads imports
   `node:*`, `src/node/`, `src/voice/`, `src/qr/` or a WebRTC library (`test/independence.test.ts`
   walks its imports); its dependencies run anywhere: `@fluent/bundle`, and `@cfworker/json-schema`, which
   checks a tool's arguments against its schema without generating code (no `eval`, so a strict CSP keeps working). The link uses the
   platform's standard `WebSocket`; audio sits behind the `Voice` port. `@roamhq/wrtc` stays an
   optional peer dependency, loaded by `nodeVoice` only; `sherpa-onnx` too, loaded by `keywordWakeWord` on its
   first word. The media sessions (`media.ts`) are loaded
   with a dynamic import once welcomed, only by a satellite with a camera or a voice.
2. **The server owns the protocol.** `schemas/` is a copy of
   the schemas of the `nestor-home` release in `.nestor-version`. To refresh:
   `uvx --from nestor-home=="$(cat .nestor-version)" nestor satellites schemas --out schemas/`, then adapt
   `wire.ts`/`protocol.ts` until the tests pass. Every message the SDK sends is validated against
   these schemas (ajv).
3. **Be lenient in what you read, strict in what you send.** An unknown message type from a newer
   core is ignored; a malformed known one is logged and dropped; what the SDK sends is checked first.
4. **Conformance is the contract.** `pnpm conformance` runs the server's
   `nestor satellites conformance` on the built CLI (a speaker that writes: `--input "node test/conformance/hum.mjs" --output none
   --text --token-file {state}/token.json`) and on the browser example in headless Chromium, aloud and
   in writing only (`--no-voice`), and filming with Chromium's fake camera (`--camera`), once per
   scenario; the enrollment scenarios set `NESTOR_PAIRING_URI`, which `scripts/browser-satellite.mjs` passes to the page as `?pairing_uri=`.
   A change to the link, pairing, text, audio or media is done when it passes. The standard it checks:
   https://nestorhome.dev/docs/satellites/protocol/ (rules N1, P1-P8, I1-I3, L1-L5, T1-T4, U1-U3, A1-A4,
   M1-M7, W1-W7, R1). The microphone checks need sound once the device listens: the CLI runs with a
   humming recorder (`test/conformance/hum.mjs`), Chromium with its fake microphone.
   See [Conformance](#conformance).
5. **The network loop never waits for the device.** `Body` methods return at once; a failing body is
   logged, never allowed to break the link. Physical safety lives in the driver.
6. **Capabilities are honest.** `text.*` and `audio.*` follow from what the driver provides (a
   `text.display` callback, `text.input`, a `voice` with a microphone or a speaker, a `vad` for
   `audio.speech_activity`, an `updater` for `device.update`, `tools` or a speaker (the SDK's `volume`) for `device.tools` and the manifest's
   `tools`, a speaker or `expression.emotion` for `device.acknowledge`); declaring one without it throws. Typed
   text and observations need their capability declared and allowed. The microphone is heard for the
   satellite's life, on the device, and opened again with a growing delay when it fails: pairing and
   the link never wait for it; a voice that fails is offered again while the link is up.
   `enrollment.qr` needs a `scanner` that really decodes camera frames: Node has none, so it never
   declares it. A `camera` declares `video.capture`, `onMedia` declares `media.indicator`.
7. **Secrets:** the token file is mode 600; a refused token is forgotten. No secret in the repo.
8. **Pairing never fails silently.** The device code always reaches the log (at warning level, so the
   default logger shows it); a refused enrollment code is said, translated, and never sent again,
   even after a restart (its SHA-256 hash, never the code, is kept in the `TokenStore`, in the Python
   SDK's JSON format); a `429` is waited out; a core that will never pair the device rejects `run`
   with a `PairingError`. Pairing methods are derived from the outputs a driver provides, never
   declared by hand: a speaker without a screen says the code with the bundled voice.
9. **People read translated sentences.** Anything shown, said or logged for a person goes through
   `Messages` (`src/locales.ts`, Fluent): add every message to every locale (`test/i18n.test.ts`),
   short and natural, no em-dash. The core's `detail` is English for logs, never shown to people.
10. **The bundled voice is shared.** `voice/` is a copy of
    `../nestor-satellite-python/src/nestor_satellite/voice/` (refresh with
    `cp -R ../nestor-satellite-python/src/nestor_satellite/voice/. voice/`). The
    sentences are `device-code-speech` and `core-unreachable-speech` (one clip); cutting the first into clips follows the Python SDK's algorithm
    exactly. Changing that sentence means recording its clips again (`scripts/voice.py` there). The sounds
    without words (`sounds` in `index.json`: `heard`, `done` and `failed`, one for each meaning of
    `intent.acknowledge`) are synthesised
    by the same script.
11. **Media sessions keep M1 to M6 in the SDK** (`media.ts`): a connection only for an
    `intent.media.open` of the link and what `welcome` allowed, an end at `close`, `max_s` and when the
    link drops (camera and microphone released), `onMedia` before anything is offered, the voice hung up
    during a call, no listening port. A driver cannot bypass them. The voice is offered only when
    `welcome.voice` is true.
12. **Waking keeps W1 to W7 in the SDK** (`wake.ts`, `satellite.ts`): asleep, only silence goes out; awake from
    the word or `wake()` until `intent.sleep`, `cancel()` or the loss of the link or the audio;
    `intent.listen` only right after the core's voice played. Every voice sends what the gate
    returns, never the microphone itself: nothing of the room reaches the core while asleep, and a
    driver cannot bypass the gate. The engine listens for the household's word, its variants and its
    sensitivity as the core last gave them, with its model only when an engine is registered for its
    format (`wakeWords`) and once its SHA-256 matches, and `observation.wake_word` says how, truthfully
    (`none` without an engine). A wake word needs a `vad` (refused otherwise): the word goes whole, for
    `wakeSpanMs` (the engine's delay plus 130 ms a letter of the longest spelling, the same in every SDK), and
    the backlog catches up only over silence. The sensitivity maps to sherpa-onnx's boost and threshold by
    `keywordTuning`, the formula every Nestor SDK shares: change it in all of them or none. The only
    engine bundled is `keywordWakeWord` (Node, sherpa-onnx
    WebAssembly, Apache-2.0, about 16 MB): npm has no sherpa-onnx build for browsers, and no permissive
    voice activity detector runs in both without a heavy runtime (Silero through onnxruntime weighs tens of
    MB). Drivers plug their own `WakeWord` and `VoiceActivity`.
13. **The device's tools and what occupies it are the SDK's** (`tools.ts`, `engaged.ts`): every
    `intent.tool.call` is answered exactly once by `observation.tool.result` (output cut to 8,000
    characters, error to 500), whatever happens: each tool's schema checked against the JSON Schema
    meta-schema when the satellite is built (`metaschema.ts`, a copy of the published one), the arguments
    against the schema before the handler runs (a schema that cannot be checked is an `error` too), a
    call while `device.tools` is not allowed refused with an `error`, the handler stopped after
    `TOOL_TIMEOUT_MS` (9 s, before the core's 10 s; the error is sent then, but `tool` stays engaged until
    the handler really ends) or when the link ends (nothing sent then). `Body.engaged` hears the whole set
    of uses (`voice`, `conversation`, `call`, `live`, `snapshot`, `tool`) only when it changes; the SDK counts them, a
    driver never declares them. `conversation` begins on `intent.attention` only while `voice` is held, and
    ends with it. `device.acknowledge` is declared by the SDK when the device can show an
    acknowledgement (a speaker, or `expression.emotion`); `intent.acknowledge` goes to the body with its `meaning`
    and, with `audio.playback` allowed and the meaning in `cues` (all by default), plays its bundled sound (a soft
    cue for `heard`, a chime for `done`, a low tone for `failed`, never words), cutting the sound before it but never
    the recorded voice's words nor a call; in Node it is laid
    over the core's frames as they arrive (one writer on the sink), in a browser Web Audio mixes it with
    the core's voice. A device with a speaker offers the SDK's own `volume` tool (`volume.ts`), never an
    application's tool of that name: `up`/`down` by 15, or `set` 0 to 100, a linear gain the voice applies on all
    it plays (`Voice.setVolume`: the sink in Node, the `<audio>` element and the bundled voice's samples in a
    browser), kept as `volume` in the store's JSON (left out at 100), read and set by the app (`setVolume`). The
    names, texts and limits are the same in the Python and Rust SDKs: change them in all three or none.
14. **Only the core says how to reach it (R1).** Every new peer, the voice's or a session's, is created with exactly
    the ICE servers of the last `welcome.ice` or `intent.ice` (`Voice.createPeer` and `Camera.createPeer` take them;
    `W3cPeer` hands the TURN credentials to `RTCPeerConnection`). After an `intent.ice` (the dispatcher's
    `iceChanged`), the voice connection is made again with the new servers once `Engagement.idle()` (asleep, no call,
    view, picture or tool), never during a conversation; a media session is not redone. No driver option and no CLI
    flag sets ICE servers. A TURN server comes with a username and a credential, a STUN server with neither.

## Conformance

The suite is the published server's `nestor satellites conformance` command, run through `uvx`; the
server's version is pinned in `.nestor-version`, the one place to bump it (deliberately, after
reading the server's changelog). `pnpm conformance` builds, then runs `test/conformance/`, one file
per satellite (CI runs each in its own job), which checks the exit status (0), that no line starts
with `FAIL`, and a few named checks. By hand:

```bash
pnpm build
uvx --from "nestor-home[voice,media]==$(cat .nestor-version)" nestor satellites conformance --deadline 20 -- \
  node dist/node/bin.js run --core '{url}' --room salon --input "node test/conformance/hum.mjs" --output none --text --token-file '{state}/token.json'
uvx --from "nestor-home[voice,media]==$(cat .nestor-version)" nestor satellites conformance --deadline 20 -- \
  node scripts/browser-satellite.mjs --core '{url}' [--no-voice] [--camera]
```

Against a local checkout of the server, replace the `--from` argument by `'../nestor[voice,media]'` (or set
`NESTOR_CONFORMANCE_FROM` for `pnpm conformance`).

## Code conventions

- TypeScript strict (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), ESM with `.js`
  import suffixes, no `any` (Biome enforces it), no DOM or Node types in the core's public API.
- Biome formats and lints, line width 120. English only.
- Async: explicit timeouts, `AbortSignal` for cancellation, resources released in `close`.
- Keep the repository lean: no new Markdown files.

## Tests

- Test behaviour, not implementation: one behaviour per test, named as a sentence.
- Hardware and network are replaced by doubles (`FakeCore` over real HTTP and WebSocket,
  `FakeVoice`, a scripted wrtc); one test runs the real `@roamhq/wrtc` in loopback.
- Cover the happy path, an unavailable core, a cancellation and a missing optional capability.
