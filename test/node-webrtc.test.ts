/** The Node adapter: over a scripted `@roamhq/wrtc`, then over the real one, loopback to a core peer. */

import { describe, expect, it } from "vitest";
import { Messages, type PeerEvents, quietLogger } from "../src/index.js";
import {
  type AudioSource,
  loadWrtc,
  nodeVoice,
  RecordingSink,
  type RTCAudioData,
  SilenceSource,
  toMono,
  type WrtcModule,
} from "../src/node/index.js";
import type { W3cPeerConnection, W3cTrack } from "../src/voice/index.js";
import { until } from "./support/core.js";

function scripted() {
  const frames: RTCAudioData[] = [];
  const sinks: { ondata: ((data: RTCAudioData) => void) | null; stopped: boolean }[] = [];
  const wrtc = {
    RTCPeerConnection: class {} as unknown as WrtcModule["RTCPeerConnection"],
    nonstandard: {
      RTCAudioSource: class {
        createTrack(): W3cTrack {
          return { kind: "audio", stop: () => {} };
        }
        onData(data: RTCAudioData) {
          frames.push(data);
        }
      },
      RTCAudioSink: class {
        ondata: ((data: RTCAudioData) => void) | null = null;
        stopped = false;
        constructor() {
          sinks.push(this);
        }
        stop() {
          this.stopped = true;
        }
      },
    },
  } satisfies WrtcModule;
  return { wrtc, frames, sinks };
}

describe("in Node", () => {
  it("feeds what the gate passes, not the microphone, to WebRTC in 10 ms frames, in real time", async () => {
    const { wrtc, frames } = scripted();
    const microphone = new SilenceSource();
    const webrtc = nodeVoice({ wrtc, source: microphone });
    const listening = new AbortController();
    let passed = 0;
    const gate = {
      pass: (pcm: Int16Array) => {
        passed += 1;
        return pcm.map(() => 7);
      },
      played() {},
    };
    const heard = webrtc.listen(gate, listening.signal);
    await until(() => passed > 0); // the microphone is heard
    const started = performance.now();
    await webrtc.open({ capture: true, playback: false });
    await until(() => frames.length >= 20);
    const elapsed = performance.now() - started;
    await webrtc.close();
    listening.abort();
    await heard;
    expect(frames.every((f) => f.samples.length === 480 && f.sampleRate === 48_000)).toBe(true);
    expect(frames.every((f) => f.samples.every((sample) => sample === 7))).toBe(true);
    expect(elapsed).toBeGreaterThan(150); // 20 frames are 200 ms of audio: paced, not sent at once
  });

  it("plays the core's audio in the sink, down-mixed and resampled, and hands the gate what it plays", async () => {
    const { wrtc, sinks } = scripted();
    const sink = new RecordingSink(16_000);
    const webrtc = nodeVoice({ wrtc, source: new SilenceSource(), sink });
    const played: Int16Array[] = [];
    const listening = new AbortController();
    const heard = webrtc.listen({ pass: (pcm) => pcm, played: (pcm) => void played.push(pcm) }, listening.signal);
    await webrtc.open({ capture: true, playback: true });
    const bridge = webrtc as unknown as { incoming(e: { track: W3cTrack }, onAudio: () => void): () => void };
    let arrived = 0;
    const stop = bridge.incoming({ track: { kind: "audio", stop: () => {} } }, () => arrived++);
    sinks[0]?.ondata?.({ samples: new Int16Array(960).fill(3000), sampleRate: 48_000, channelCount: 2 });
    stop();
    await webrtc.close();
    listening.abort();
    await heard;
    expect(arrived).toBe(1);
    expect(played).toEqual([new Int16Array(160).fill(3000)]); // what the sink plays (W5)
    expect(sink.samples).toBe(160);
    expect(sinks[0]?.stopped).toBe(true);
  });

  it("plays the core's audio at the satellite's volume, the gate hearing the core's voice as it came", async () => {
    const { wrtc, sinks } = scripted();
    const sink = new RecordingSink(48_000);
    const webrtc = nodeVoice({ wrtc, source: new SilenceSource(), sink });
    const played: Int16Array[] = [];
    const listening = new AbortController();
    const heard = webrtc.listen({ pass: (pcm) => pcm, played: (pcm) => void played.push(pcm) }, listening.signal);
    await webrtc.open({ capture: true, playback: true });
    const bridge = webrtc as unknown as { incoming(e: { track: W3cTrack }, onAudio: () => void): () => void };
    const stop = bridge.incoming({ track: { kind: "audio", stop: () => {} } }, () => {});
    const frame = { samples: new Int16Array(480).fill(3000), sampleRate: 48_000 };
    webrtc.setVolume(25);
    sinks[0]?.ondata?.(frame);
    webrtc.setVolume(0);
    sinks[0]?.ondata?.(frame);
    stop();
    await webrtc.close();
    listening.abort();
    await heard;
    expect(sink.chunks).toEqual([new Int16Array(480).fill(750), new Int16Array(480)]);
    expect(played).toEqual([frame.samples, frame.samples]); // W5 counts the core's voice, not the speaker's level
  });

  it("lays the chime over the core's frames while they play: one writer on the sink, nothing cut", async () => {
    const { wrtc, sinks } = scripted();
    const sink = new RecordingSink(16_000);
    const webrtc = nodeVoice({ wrtc, sink });
    const recorded = webrtc.recorded?.(new Messages("en"), quietLogger);
    await webrtc.open({ capture: false, playback: true });
    const bridge = webrtc as unknown as { incoming(e: { track: W3cTrack }, onAudio: () => void): () => void };
    const stop = bridge.incoming({ track: { kind: "audio", stop: () => {} } }, () => {});
    const voice = new Int16Array(480).fill(2000); // 10 ms of the core's voice, mono at 48 kHz
    const frames = setInterval(() => sinks[0]?.ondata?.({ samples: voice, sampleRate: 48_000 }), 10);
    try {
      recorded?.cue("done");
      await until(() => recorded?.speaking === false && sink.chunks.length > 40, 5000);
    } finally {
      clearInterval(frames);
    }
    const heard = sink.chunks.length;
    stop();
    await webrtc.close();
    // Only the core's frames reached the sink, each 10 ms long: the chime rode on them.
    expect(sink.chunks.slice(0, heard).every((chunk) => chunk.length === 160)).toBe(true);
    const chimed = sink.chunks.filter((chunk) => chunk.some((sample) => sample !== 2000));
    expect(chimed.length).toBeGreaterThan(5);
    // The core's voice under it is still there: the chime is added, not put in its place.
    const all = Int16Array.from(sink.chunks.flatMap((chunk) => [...chunk]));
    expect(all.reduce((sum, sample) => sum + sample, 0) / all.length).toBeCloseTo(2000, -2);
  });

  it("declares the audio it was given: a source for capture, a sink for playback", () => {
    expect([nodeVoice({ source: new SilenceSource() }).capture, nodeVoice({}).capture]).toEqual([true, false]);
    expect([nodeVoice({ sink: new RecordingSink() }).playback, nodeVoice({}).playback]).toEqual([true, false]);
  });

  it("hears the microphone while it listens, whatever the connections, and releases it after", async () => {
    let started = 0;
    let closed = 0;
    const microphone = new SilenceSource();
    const source: AudioSource = {
      sampleRate: microphone.sampleRate,
      read: () => microphone.read(),
      start: async () => void started++,
      close: async () => void closed++,
    };
    const voice = nodeVoice({ wrtc: scripted().wrtc, source });
    let passed = 0;
    const listening = new AbortController();
    const heard = voice.listen(
      {
        pass: (pcm) => {
          passed += 1;
          return pcm;
        },
        played() {},
      },
      listening.signal,
    );
    await until(() => passed >= 3); // with no connection at all
    for (const capture of [true, false, true]) {
      await voice.open({ capture, playback: false });
      await voice.close();
    }
    await voice.open({ capture: true, playback: false });
    const before = passed;
    await until(() => passed >= before + 3); // a connection ended long ago holds nothing up
    await voice.close();
    expect([started, closed]).toEqual([1, 0]);
    listening.abort();
    await heard;
    expect([started, closed]).toEqual([1, 1]);
  });

  it("sends silence in real time while the microphone is not heard, then what the gate passes", async () => {
    const { wrtc, frames } = scripted();
    let fail: (error: Error) => void = () => {};
    const dead: AudioSource = {
      sampleRate: 48_000,
      read: () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    };
    const voice = nodeVoice({ wrtc, source: dead });
    const listening = new AbortController();
    const heard = voice.listen({ pass: (pcm) => pcm, played() {} }, listening.signal);
    heard.catch(() => {});
    await voice.open({ capture: true, playback: false });
    fail(new Error("the recorder exited")); // the microphone stops while the connection sends
    await expect(heard).rejects.toThrow("the recorder exited");
    await until(() => frames.length >= 5);
    await voice.close();
    expect(frames.every((f) => f.samples.every((sample) => sample === 0))).toBe(true);
  });

  it("says which package to install when the WebRTC library is missing", async () => {
    const missing = async (): Promise<WrtcModule> => {
      throw new Error("Cannot find package");
    };
    await expect(nodeVoice({ wrtc: missing }).open({ capture: false, playback: false })).rejects.toThrow(
      "Cannot find package",
    );
    await expect(loadWrtc()).resolves.toHaveProperty("RTCPeerConnection");
  });

  it("averages channels and resamples linearly", () => {
    expect([
      ...toMono({ samples: Int16Array.from([10, 20, 30, 50]), sampleRate: 8000, channelCount: 2 }, 8000),
    ]).toEqual([15, 40]);
    expect([...toMono({ samples: Int16Array.from([0, 100]), sampleRate: 8000 }, 16_000)]).toEqual([0, 50, 100, 100]);
  });
});

describe("over the real @roamhq/wrtc", () => {
  it("carries audio both ways with a core peer through the ICE servers it gave, and nothing else", async () => {
    const wrtc = await loadWrtc();
    const sink = new RecordingSink();
    const webrtc = nodeVoice({ source: new SilenceSource(), sink });
    await webrtc.open({ capture: true, playback: true });
    const log: string[] = [];
    const events: PeerEvents = { onClosed: (reason) => log.push(`closed: ${reason}`), onAudio: () => {} };
    // The core's servers, a TURN server's credentials and transports included: none answers here, the host path wins.
    const ice = [
      { urls: ["stun:127.0.0.1:9"] },
      {
        urls: ["turn:127.0.0.1:9?transport=udp", "turns:127.0.0.1:9?transport=tcp"],
        username: "1760000000:salon",
        credential: "c2Vj",
      },
    ];
    const peer = await webrtc.createPeer(events, ice);

    // The core: answers the offer, sends a tone, listens.
    const core = new wrtc.RTCPeerConnection({ iceServers: [] }) as W3cPeerConnection & {
      ondatachannel: ((e: unknown) => void) | null;
      getTransceivers(): { sender: { replaceTrack(t: W3cTrack): Promise<void> }; direction: string }[];
      createAnswer(): Promise<{ sdp?: string; type: string }>;
    };
    const tone = new wrtc.nonstandard.RTCAudioSource();
    let channels = 0;
    let heard = 0;
    core.ondatachannel = () => channels++;
    core.ontrack = ({ track }) => {
      const receiver = new wrtc.nonstandard.RTCAudioSink(track);
      receiver.ondata = () => heard++;
    };
    const offer = await peer.offer();
    expect(offer.sdp).toMatch(/a=candidate/);
    expect(offer.sdp).not.toMatch(/m=application/); // audio only: no data channel
    await core.setRemoteDescription(offer);
    const transceiver = core.getTransceivers()[0];
    if (transceiver === undefined) throw new Error("no audio transceiver in the offer");
    transceiver.direction = "sendrecv";
    await transceiver.sender.replaceTrack(tone.createTrack());
    const answer = await core.createAnswer();
    await core.setLocalDescription({ sdp: answer.sdp ?? "", type: "answer" });
    await until(() => core.iceGatheringState === "complete", 5000);
    await peer.accept({ sdp: core.localDescription?.sdp ?? "", type: "answer" });

    const samples = new Int16Array(480).map((_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 48_000)));
    const sending = setInterval(() => tone.onData({ samples, sampleRate: 48_000 }), 10);
    try {
      await until(() => heard > 5 && sink.samples > 4800, 8000).catch((error: unknown) => {
        throw new Error(`${String(error)}: ${JSON.stringify({ log, heard, played: sink.samples })}`);
      });
    } finally {
      clearInterval(sending);
      await peer.close();
      core.close();
      await webrtc.close();
    }
    expect(channels).toBe(0);
  }, 20_000);
});
