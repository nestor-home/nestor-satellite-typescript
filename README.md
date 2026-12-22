# @nestor-home/satellite

TypeScript SDK to write **satellites** for [Nestor](https://nestorhome.dev), in browsers and in
Node: devices (a tab on a wall tablet, a Raspberry Pi speaker, a robot) that pair with a Nestor
server, hold one WebSocket link to it, talk with the assistant in writing, aloud or both, carry out
its intents and report what they observe, following the `nestor.satellite/1` protocol. A device
with a camera can be watched, and one with a microphone and a speaker called, in sessions a person
opens in Nestor. It does not depend on the Nestor server.

**Documentation:** [nestorhome.dev/docs/sdks/typescript](https://nestorhome.dev/docs/sdks/typescript/)
(Node, pairing options, QR codes, the command, conformance).

```bash
pnpm add @nestor-home/satellite
pnpm add @roamhq/wrtc   # in Node, to talk aloud
pnpm add sherpa-onnx    # in Node, to wake on the household's word
```

A tab that writes with the assistant needs no WebRTC: the main entry point is the link, text,
intents and observations.

```ts
import { IDENTIFY, LocalStorageTokenStore, Manifest, Satellite } from "@nestor-home/satellite";

const satellite = new Satellite({
  core: location.origin,
  manifest: Manifest.of({ id: "tablette-cuisine", model: "browser", room: "cuisine" }, IDENTIFY),
  tokens: new LocalStorageTokenStore(),
  // declares text.display and text.input
  text: { display: (text, final) => show(text, final), input: true },
  pairing: {
    // the device code to type in Nestor; `code` is null once it is no longer needed
    display: (code, text) => {
      document.querySelector("#code")!.textContent = code ?? "";
      document.querySelector("#status")!.textContent = text;
    },
  },
  body: {
    behavior: (behavior) => (document.body.dataset.behavior = behavior),
    identify: () => document.body.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 500, iterations: 6 }),
  },
});
satellite.run();
form.onsubmit = () => satellite.sendText(input.value); // a turn of the kitchen's conversation
```

To talk aloud too, give it a voice (declares `audio.capture` and `audio.playback`):

```ts
import { browserVoice } from "@nestor-home/satellite/voice";

const satellite = new Satellite({
  ...options,
  voice: browserVoice(),
  body: {
    // what occupies the device: voice (awake), conversation, call, live, snapshot, tool; empty when it rests
    engaged: (uses) => (talk.dataset.awake = String(uses.has("voice"))),
    acknowledge: (meaning) => flash(meaning), // heard, done or failed; the SDK also plays a short sound for it
  },
});
start.onclick = () => satellite.run(); // a click: browsers only play sound after a gesture
talk.onpointerdown = () => satellite.cancel() || satellite.wake(); // tap to talk, tap again to cut off
```

The microphone goes to Nestor only while the device is awake; asleep, it sends silence. Something
wakes it: a person through its program (`wake()`: a button, a touch), or the household's word, heard on
the device by the `wakeWord` engine you give it, with a `vad`. Woken by its word, the device sends the word whole
(as long as its longest spelling takes to say), then the rest, catching up with real time over the silence the
`vad` tells: Nestor takes the word off what it hears. It stays awake while the conversation goes on: Nestor
puts it back to sleep when the person or the assistant closes it, or when nothing was said to the
assistant for a while, and may keep listening right after a question it asked aloud. A device with no trigger never sends its
microphone otherwise. Woken while Nestor cannot be reached, a device with a speaker says so in the
bundled voice. See [Waking](https://nestorhome.dev/docs/satellites/protocol/) in the protocol.

A household has one wake word, set in Nestor, with its written variants (other spellings that should
wake it too) and a sensitivity from 0 to 1 (higher: fewer misses, more false wakes). The SDK hands all
three to the engine whenever Nestor gives or changes them, and tells Nestor how the device listens (by
keywords, with a model trained for the word, or not at all). As everywhere in the protocol, an unset
field is absent, never `null`: no `model` without one, no `error` in `observation.wake_word` when
nothing went wrong. `listenFor` is what the engine listens
for until Nestor gives its own.

Engines register by the format of the model they load: `wakeWords({ keywords, models })` is one
`WakeWord` that sends a model to the engine of its format and everything else to the keywords
engine. When the household has a model of a format the device has an engine for, the SDK fetches it
from Nestor and checks its SHA-256 first; for any other format, or a model that cannot be fetched,
checked or loaded, the keywords engine listens and Nestor is told why. A new format needs one more
engine, nothing in the protocol nor in Nestor. No engine for a dedicated model is bundled.

In Node, `keywordWakeWord()` (`@nestor-home/satellite/keywords`, with the optional `sherpa-onnx`
package) is the keywords engine. It is keyword spotting, not transcription: the word and each
variant are spelled into the model's pieces (accents dropped, upper case, split into words at spaces
and at punctuation other than an apostrophe, longest piece first), and
the decoder searches the sound for those sequences only, so any word the model can spell works with
no training and nothing else is ever recognised. The sensitivity `s` sets each keyword's boosting
score and trigger threshold, by the same formula in every Nestor SDK (`keywordTuning`):

```text
boost     = 0.5 + s         (0.5 to 1.5; 1.0 at 0.5, sherpa-onnx's default)
threshold = 0.45 - 0.4 * s  (0.45 to 0.05; 0.25 at 0.5, sherpa-onnx's default)
```

Its default model (English, 17.6 MB) is downloaded once into `~/.cache/nestor-satellite` and its
SHA-256 checked; `folder` takes another sherpa-onnx keyword spotting model. A variant the model
cannot spell is left out, with a warning.

A wake word needs a voice activity detector: `sileroVad()` runs Silero VAD (MIT) in the same package, its
model (0.6 MB) downloaded once and checked the same way. It also declares `audio.speech_activity`.

```ts
import { keywordWakeWord, sileroVad } from "@nestor-home/satellite/keywords";
import { nodeVoice } from "@nestor-home/satellite/node";

const satellite = new Satellite({
  ...options,
  voice: nodeVoice({ source, sink }),
  wakeWord: keywordWakeWord(),
  vad: await sileroVad(),
});
```

sherpa-onnx has no build for browsers on npm: in a browser, plug your own `WakeWord` and `VoiceActivity`, or wake
the device with `wake()`.

In Node, the machine's microphone and speaker, with nothing to write (`--text` to write in the
terminal too, `--no-voice` for the terminal alone). With `sherpa-onnx` installed next to it, the
household's word wakes it (`--wake-word`, `--wake-variants "<a>,<b>"` and `--wake-sensitivity 0..1`
until Nestor gives it, `--keywords-model` for another model);
`--enter-to-talk` wakes it with Enter, and `--no-heard-cue` keeps it silent while Nestor works on a request:

```bash
npm install -g @nestor-home/satellite sherpa-onnx
NESTOR_PAIRING_URI='nestor+http://nestor.local:8471/?code=K7QF2M9X' nestor-satellite run --room salon --wake-word "Richie" --wake-variants "Ritchie,Richi"
```

A camera (`@nestor-home/satellite/video`, declares `video.capture`) films only in a session a person
opens in Nestor, and a voice with a microphone and a speaker also takes calls. The SDK keeps the
rules itself: it connects only when its link asks, for what it was allowed, ends the session when
told, at its time limit or when the link drops, hangs up the assistant's voice during a call, and
never listens on a port. `onMedia` shows when something is filmed or heard (declares
`media.indicator`):

```ts
import { browserCamera } from "@nestor-home/satellite/video"; // or patternCamera() to try

const satellite = new Satellite({
  ...options,
  voice: browserVoice(),
  camera: browserCamera(),
  onMedia: (active) => (light.hidden = !active),
});
```

Nestor lets a device film only over TLS (`https://`), or on Nestor's machine.

Only Nestor says how to reach it live (rule R1): every new audio or media connection uses exactly the
STUN and TURN servers Nestor gave last, in `welcome` and then in `intent.ice` before its TURN
credentials expire, credentials included. When new servers come, the voice connection is made again
with them as soon as the device is asleep and nothing occupies it (no call, view, picture or tool),
never during a conversation; a media session keeps its own until it ends. There is no option to set
them on the device: a network that needs a relay is set up once, in Nestor.

A device can offer the assistant tools of its own (declares `device.tools`): what it can do beyond
talking, offered to the model only in the conversations held through it. Each tool has a name, a
description for the model, the JSON Schema of its arguments, whether it only reads the world or
changes it, and a handler. The SDK checks each schema against the JSON Schema meta-schema when the
satellite is built, checks the arguments against it, gives the handler 9 s, and answers every call
exactly once: the text the handler returns, or why it failed. At most 20 tools.

```ts
const satellite = new Satellite({
  ...options,
  tools: [
    {
      name: "blink",
      description: "Blink the tablet's screen, to show where it is.",
      parameters: { type: "object", properties: { times: { type: "integer", minimum: 1, maximum: 5 } } },
      risk: "write",
      run: async ({ times = 3 }) => {
        await blink(Number(times));
        return "blinked";
      },
    },
  ],
});
```

A device with a speaker also offers the SDK's own `volume` tool, declared by itself (an application's tool
cannot take that name): the assistant turns the sound up or down by 15, or sets it from 0 to 100, and hears
"The volume is now <n>.". The level is a gain on everything the device plays (Nestor's voice, a call, the
acknowledgement's sounds, the recorded voice): 100 by default, the sound as it is; 0 is silence. It is kept in the `TokenStore` beside the
token, so a restarted device plays at the level it had. The application reads it and sets it too, for a hardware
button or a slider:

```ts
volumeUp.onclick = () => satellite.setVolume((satellite.volume ?? 100) + 15); // rounded, kept between 0 and 100
```

`body.engaged` hears the whole set of what occupies the device each time it changes: awake for the
assistant (`voice`), with `conversation` once the core says the exchange goes on, a `call`, a `live`
view, a `snapshot` being taken, a `tool` call running. A robot gives a light, quick sign for `voice`
alone and raises its head for the rest. A device with a speaker or `expression.emotion` declares
`device.acknowledge` by itself, and `body.acknowledge` hears what the assistant makes of a turn, without a
word: `heard`, it heard and is at work (it may come again when the answer is slow);
`done`, a quick action asked aloud was done and nothing will be said (a light turned on); `failed`, it could
not answer and no words will come. A device with a speaker also plays a short sound for each: a soft cue,
a chime, a low tone. It never plays over the recorded voice's words nor into a call, and it is mixed with
Nestor's voice without cutting it. `cues` chooses the meanings that make a sound (all by default): leave
`heard` out for a device that stays silent while the assistant works (`--no-heard-cue` on the command line).

```ts
const satellite = new Satellite({ ...options, voice: browserVoice(), cues: ["done", "failed"] });
```

A device that can update its own software gives an `updater` (declares `device.update`): it finds
newer versions at the software's own source and installs them, and Nestor's admin asks it to. The
manifest names that software (`software`, this SDK by default; a driver published as its own package
names it).

The recorded voice that says device codes, and that Nestor cannot be reached, is shared under CC BY 4.0, and
the acknowledgement's sounds are CC0: see [`voice/LICENSE`](voice/LICENSE).

## Development

```bash
pnpm install       # also installs a pre-push hook (lefthook): Biome and the typecheck
pnpm lint && pnpm typecheck && pnpm test
pnpm conformance   # the published server's conformance suite (uvx; version in .nestor-version)
```

## License

MIT
