/** The browser's voice and the W3C peer, over a scripted `RTCPeerConnection` (real browsers: `pnpm conformance`). */

import { afterEach, describe, expect, it, vi } from "vitest";
import { Messages, type PeerEvents, quietLogger } from "../src/index.js";
import { browserCamera } from "../src/video/index.js";
import {
  type AudioElementLike,
  browserSpeech,
  browserVoice,
  type W3cPeerConnectionConstructor,
  type W3cTrack,
  type W3cTrackEvent,
  webAudioSpeaker,
} from "../src/voice/index.js";
import { until } from "./support/core.js";
import { RecordingSpeaker } from "./support/voice.js";

class Track implements W3cTrack {
  stopped = false;
  constructor(readonly kind = "audio") {}
  stop() {
    this.stopped = true;
  }
}

class Connection {
  static last: Connection | null = null;
  localDescription: { sdp: string; type: string } | null = null;
  iceGatheringState = "new";
  connectionState = "new";
  onicegatheringstatechange: ((event: unknown) => void) | null = null;
  onconnectionstatechange: ((event: unknown) => void) | null = null;
  ontrack: ((event: W3cTrackEvent) => void) | null = null;
  tracks: W3cTrack[] = [];
  transceivers: string[] = [];
  remote: { sdp: string; type: string } | null = null;
  closed = false;

  constructor(readonly configuration: ConstructorParameters<W3cPeerConnectionConstructor>[0]) {
    Connection.last = this;
  }
  addTrack(track: W3cTrack) {
    this.tracks.push(track);
  }
  addTransceiver(kind: string) {
    this.transceivers.push(kind);
  }
  async createOffer() {
    return { sdp: "v=0 no candidates yet", type: "offer" };
  }
  async setLocalDescription(description: { sdp: string; type: string }) {
    this.localDescription = description;
    this.iceGatheringState = "gathering";
    setTimeout(() => {
      this.localDescription = { sdp: `${description.sdp} + candidates`, type: "offer" };
      this.iceGatheringState = "complete";
      this.onicegatheringstatechange?.({});
    }, 5);
  }
  async setRemoteDescription(description: { sdp: string; type: string }) {
    this.remote = description;
  }
  close() {
    this.closed = true;
  }
}

function events(): PeerEvents & { log: unknown[] } {
  const log: unknown[] = [];
  return {
    log,
    onClosed: (reason) => log.push(`closed: ${reason}`),
    onAudio: () => log.push("audio"),
  };
}

class Microphone extends Track {
  onended: (() => void) | null = null;
}

let microphone = new Microphone();
const element: AudioElementLike & { played: number } = {
  srcObject: null,
  volume: 1,
  played: 0,
  play: async () => {
    element.played += 1;
  },
};

/** What the gate's Web Audio graph was made of: what feeds the worklet's inputs, and whether it was closed. */
class GateContext {
  static last: GateContext | null = null;
  readonly sampleRate = 48_000;
  readonly gated = new Track();
  readonly inputs: { stream: unknown; input: number | undefined; connected: boolean }[] = [];
  modules = 0;
  closed = false;
  readonly audioWorklet = {
    addModule: async (url: string) => {
      expect(url).toMatch(/^blob:/);
      this.modules += 1;
    },
  };
  constructor() {
    GateContext.last = this;
  }
  async resume() {}
  async close() {
    this.closed = true;
  }
  createMediaStreamSource(stream: unknown) {
    const input = { stream, input: undefined as number | undefined, connected: false };
    this.inputs.push(input);
    return {
      connect: (_to: unknown, _output?: number, at?: number) => {
        input.input = at;
        input.connected = true;
      },
      disconnect: () => {
        input.connected = false;
      },
    };
  }
  createMediaStreamDestination() {
    return { stream: { getAudioTracks: () => [this.gated] }, connect() {}, disconnect() {} };
  }
}

/** The worklet, as the page sees it: what it posts (the microphone's frames) and what the page posts back. */
class GateNode {
  static last: GateNode | null = null;
  readonly posted: unknown[] = [];
  readonly port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage: (message: unknown) => void this.posted.push(message),
  };
  constructor(
    readonly context: GateContext,
    readonly name: string,
  ) {
    GateNode.last = this;
  }
  connect() {}
  disconnect() {}
  /** The audio thread posts this to the page. */
  post(data: unknown) {
    this.port.onmessage?.({ data });
  }
}

function browser(mediaDevices: unknown = { getUserMedia: async () => ({ getAudioTracks: () => [microphone] }) }) {
  microphone = new Microphone();
  vi.stubGlobal("RTCPeerConnection", Connection);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("AudioContext", GateContext);
  vi.stubGlobal("AudioWorkletNode", GateNode);
  vi.stubGlobal("navigator", { mediaDevices });
}

/** A gate that marks what it passes, and counts the core's voice played. */
function marking() {
  return {
    heard: 0,
    voiced: 0,
    pass(pcm: Int16Array): Int16Array {
      this.heard += 1;
      return pcm.map(() => 7);
    },
    played(pcm: Int16Array) {
      this.voiced += pcm.length;
    },
  };
}

/** The voice, listening through `gate` until the returned stop is called. */
async function listening(voice: ReturnType<typeof browserVoice>, gate = marking()) {
  const stop = new AbortController();
  const heard = voice.listen(gate, stop.signal);
  heard.catch(() => {});
  await until(() => GateNode.last !== null && GateNode.last.port.onmessage !== null);
  return {
    gate,
    heard,
    stop: async () => {
      stop.abort();
      await heard;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  element.srcObject = null;
  element.volume = 1;
  GateNode.last = null;
});

describe("in a browser", () => {
  it("sends what the gate passes of the microphone, audio only, through the ICE servers given, once every candidate is gathered", async () => {
    browser();
    const voice = browserVoice({ element });
    expect([voice.capture, voice.playback]).toEqual([true, true]);
    const { gate, stop } = await listening(voice);
    const node = GateNode.last as GateNode;
    const context = GateContext.last as GateContext;
    expect(context.inputs).toMatchObject([{ input: 0, connected: true }]); // the microphone feeds the worklet
    node.post({ heard: new Int16Array(960).fill(1000) });
    expect(gate.heard).toBe(1);
    expect(node.posted).toEqual([new Int16Array(960).fill(7)]); // the gate's frame goes out, not the microphone's
    await voice.open({ capture: true, playback: true });
    const ice = [
      { urls: ["stun:turn.example:3478"] },
      { urls: ["turn:turn.example:3478?transport=udp"], username: "1760000000:salon", credential: "c2Vj" },
    ];
    const peer = await voice.createPeer(events(), ice);
    const pc = Connection.last as Connection;
    expect(pc.configuration).toEqual({ iceServers: ice }); // the TURN server's credentials included
    expect(pc.tracks).toEqual([context.gated]);
    expect(await peer.offer()).toEqual({ sdp: "v=0 no candidates yet + candidates", type: "offer" });
    await peer.accept({ sdp: "answer", type: "answer" });
    expect(pc.remote).toEqual({ sdp: "answer", type: "answer" });
    await stop();
  });

  it("declares only the audio it has", () => {
    expect([browserVoice({ microphone: false }).capture, browserVoice({ microphone: false }).playback]).toEqual([
      false,
      true,
    ]);
    expect(browserVoice({ element: null }).playback).toBe(false);
  });

  it("ends the peer when the connection fails, and closes everything once", async () => {
    browser();
    const voice = browserVoice();
    await voice.open({ capture: false, playback: false });
    const seen = events();
    const peer = await voice.createPeer(seen, []);
    const pc = Connection.last as Connection;
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.({});
    expect(seen.log).toEqual(["closed: the connection failed"]);
    await peer.close();
    await peer.close();
    expect(pc.closed).toBe(true);
  });

  it("without audio.capture allowed, receives without sending the microphone", async () => {
    browser();
    const voice = browserVoice();
    const { stop } = await listening(voice);
    await voice.open({ capture: false, playback: true });
    await voice.createPeer(events(), []);
    expect((Connection.last as Connection).tracks).toEqual([]);
    expect((Connection.last as Connection).transceivers).toEqual(["audio"]);
    await stop();
  });

  it("plays the core's voice in the element, and the gate hears it as it plays (W5)", async () => {
    browser();
    const voice = browserVoice({ element });
    const { gate, stop } = await listening(voice);
    const node = GateNode.last as GateNode;
    await voice.open({ capture: true, playback: true });
    const seen = events();
    const peer = await voice.createPeer(seen, []);
    const stream = { id: "remote" };
    (Connection.last as Connection).ontrack?.({ track: new Track(), streams: [stream] });
    expect(element.srcObject).toBe(stream);
    expect(element.played).toBeGreaterThan(0);
    expect(seen.log).toEqual(["audio"]);
    expect((GateContext.last as GateContext).inputs).toContainEqual({ stream, input: 1, connected: true });
    node.post({ played: new Int16Array(960).fill(3000) });
    expect(gate.voiced).toBe(960); // the core's voice reaches the gate as it plays
    await peer.close();
    await voice.close();
    expect(element.srcObject).toBeNull();
    expect((GateContext.last as GateContext).inputs.at(-1)?.connected).toBe(false);
    await stop();
  });

  it("plays the core's voice and its own at the satellite's volume", async () => {
    browser();
    const chime = async (level: number) => {
      const speaker = new RecordingSpeaker();
      const voice = browserVoice({ element, speaker });
      voice.setVolume(level);
      const recorded = voice.recorded?.(new Messages("en"), quietLogger);
      recorded?.cue("done");
      await until(() => speaker.samples > 0 && recorded?.speaking === false);
      return { voice, peak: speaker.audio().reduce((loudest, sample) => Math.max(loudest, Math.abs(sample)), 0) };
    };
    const loud = await chime(100);
    const { voice, peak } = await chime(40);
    expect(peak).toBeCloseTo(loud.peak * 0.4, -1);
    await voice.open({ capture: false, playback: true });
    expect(element.volume).toBe(0.4);
    voice.setVolume(70);
    expect(element.volume).toBe(0.7);
    await voice.close();
  });

  it("hears the microphone until stopped, then stops it and closes Web Audio; a microphone that ends fails", async () => {
    browser();
    const voice = browserVoice();
    const first = await listening(voice);
    await first.stop();
    expect(microphone.stopped).toBe(true);
    expect((GateContext.last as GateContext).closed).toBe(true);
    browser();
    const second = await listening(voice);
    microphone.onended?.();
    await expect(second.heard).rejects.toThrow(/microphone stopped/);
    expect(microphone.stopped).toBe(true);
  });

  it("sends silence from a connection opened before the microphone is heard, then the microphone", async () => {
    browser();
    const voice = browserVoice();
    await voice.open({ capture: true, playback: true }); // a person has not allowed the microphone yet
    await voice.createPeer(events(), []);
    const context = GateContext.last as GateContext;
    expect((Connection.last as Connection).tracks).toEqual([context.gated]);
    expect(context.inputs).toEqual([]); // nothing of the room feeds it
    const { stop } = await listening(voice);
    expect(GateContext.last).toBe(context); // the same track, now fed by the microphone through the gate
    expect(context.inputs).toMatchObject([{ input: 0, connected: true }]);
    await stop();
    expect(context.closed).toBe(false); // the connection still sends it
    await voice.close();
    expect(context.closed).toBe(true);
  });

  it("fails clearly when the microphone cannot open", async () => {
    const stop = new AbortController().signal;
    browser();
    vi.stubGlobal("navigator", {}); // an insecure context: no mediaDevices
    await expect(browserVoice().listen(marking(), stop)).rejects.toThrow(/https or localhost/);
    browser({
      getUserMedia: async () => {
        throw new Error("NotAllowedError");
      },
    });
    await expect(browserVoice().listen(marking(), stop)).rejects.toThrow(/NotAllowedError/);
    expect(GateContext.last?.closed ?? true).toBe(true);
  });

  it("fails clearly where there is no WebRTC", async () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    await expect(browserVoice().open({ capture: false, playback: false })).rejects.toThrow(/no WebRTC/);
  });
});

describe("the browser's camera", () => {
  it("films only between open and close, its video on the connection, with the voice's audio in a call", async () => {
    const lens = new Track("video");
    const getUserMedia = vi.fn(async (constraints: { video?: unknown; audio?: unknown }) =>
      constraints.video ? { getVideoTracks: () => [lens] } : { getAudioTracks: () => [microphone] },
    );
    browser({ getUserMedia });
    const camera = browserCamera();
    expect(getUserMedia).not.toHaveBeenCalled();
    await camera.open();
    const voice = browserVoice({ element });
    const { stop } = await listening(voice);
    await voice.open({ capture: true, playback: true });
    const peer = await camera.createPeer(events(), voice, []);
    expect((Connection.last as Connection).tracks).toEqual([lens, (GateContext.last as GateContext).gated]);
    await peer.close();
    await stop();
    await camera.close();
    expect(lens.stopped).toBe(true);
    await camera.open();
    const ice = [
      { urls: ["turns:turn.example:5349?transport=tcp"], username: "1760000000:entree", credential: "c2Vj" },
    ];
    await camera.createPeer(events(), null, ice);
    expect((Connection.last as Connection).tracks).toEqual([lens]); // watching carries no sound of the room
    expect((Connection.last as Connection).configuration).toEqual({ iceServers: ice });
  });

  it("fails clearly when the camera cannot open", async () => {
    browser({
      getUserMedia: async () => {
        throw new Error("NotAllowedError");
      },
    });
    await expect(browserCamera().open()).rejects.toThrow(/camera did not open: NotAllowedError/);
  });
});

describe("the browser's voice", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("says each sentence in the language given, the latest replacing the one still being said", () => {
    const said: { text: string; lang: string }[] = [];
    vi.stubGlobal("speechSynthesis", { speak: (u: { text: string; lang: string }) => said.push(u), cancel: vi.fn() });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        lang = "";
        constructor(readonly text: string) {}
      },
    );
    const speak = browserSpeech({ lang: "fr-FR" });
    speak?.("Mon code d'appairage est 0, 4, 2.");
    expect(said).toMatchObject([{ text: "Mon code d'appairage est 0, 4, 2.", lang: "fr-FR" }]);
  });

  it("is absent where the browser cannot speak, so the satellite does not declare it", () => {
    vi.stubGlobal("speechSynthesis", undefined);
    expect(browserSpeech()).toBeUndefined();
  });
});

describe("the bundled voice in a browser", () => {
  class Context {
    currentTime = 0;
    readonly destination = "speakers";
    readonly started: { at: number; samples: Float32Array; stopped: boolean }[] = [];
    resumed = 0;
    async resume() {
      this.resumed += 1;
    }
    createBuffer(_channels: number, length: number, rate: number) {
      const samples = new Float32Array(length);
      return { duration: length / rate, samples, copyToChannel: (from: Float32Array) => samples.set(from) };
    }
    createBufferSource() {
      const context = this;
      const node = {
        buffer: null as { samples: Float32Array } | null,
        onended: null as (() => void) | null,
        connect: (to: unknown) => expect(to).toBe("speakers"),
        start(at: number) {
          context.started.push({ at, samples: node.buffer?.samples ?? new Float32Array(), stopped: false });
        },
        stop() {
          const started = context.started.find((s) => s.samples === node.buffer?.samples);
          if (started) started.stopped = true;
        },
      };
      return node;
    }
  }

  it("plays what it is given back to back with Web Audio, and silences it at once when flushed", () => {
    const context = new Context();
    const speaker = webAudioSpeaker({ context: () => context, load: async () => new Uint8Array() });
    if (speaker === undefined) throw new Error("no speaker");
    speaker.write(new Int16Array(1600).fill(16384)); // 100 ms at 16 kHz
    speaker.write(new Int16Array(800));
    expect(context.started.map((s) => s.at)).toEqual([0, 0.1]);
    expect(context.started[0]?.samples[0]).toBe(0.5);
    expect(context.resumed).toBe(1);
    speaker.flush?.();
    expect(context.started.every((s) => s.stopped)).toBe(true);
    context.currentTime = 2;
    speaker.write(new Int16Array(160));
    expect(context.started.at(-1)?.at).toBe(2);
  });

  it("is not there in a browser without Web Audio, nor when the page says it has no speaker", () => {
    const recorded = (voice: ReturnType<typeof browserVoice>) => voice.recorded?.(new Messages("en"), quietLogger);
    expect(webAudioSpeaker()).toBeUndefined(); // Node has no AudioContext
    expect(recorded(browserVoice())).toBeUndefined();
    const speaker = webAudioSpeaker({ context: () => new Context() }) ?? null;
    expect(recorded(browserVoice({ speaker }))).toBeDefined();
    expect(recorded(browserVoice({ speaker, element: null }))).toBeUndefined();
    expect(recorded(browserVoice({ speaker: null }))).toBeUndefined();
  });
});
