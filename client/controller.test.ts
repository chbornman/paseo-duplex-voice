import { describe, expect, it } from "vitest";
import { decodeAudioPush } from "../shared/voice";
import { DuplexVoiceController } from "./controller";

function createHarness() {
  const pushed: Uint8Array[] = [];
  let captureListener: ((pcm: Uint8Array) => void) | null = null;
  let state: Record<string, unknown> = {
    status: "stopped",
    sessionId: null,
    error: null,
    voice: "default",
    voices: ["default"],
    style: "concise",
    endpoint: "ws://127.0.0.1:8000/v1/realtime",
    endpointDefault: "ws://127.0.0.1:8000/v1/realtime",
    unitsSent: 0,
    pendingEvents: 0,
    memoryCount: 0,
    watcherCount: 0,
  };
  const audioSession = {
    sampleRate: 48000,
    startCapture: async () => {},
    stopCapture: async () => {},
    onCaptureData: (listener: (pcm: Uint8Array) => void) => {
      captureListener = listener;
      return () => {};
    },
    onVolume: () => () => {},
    onInterruption: () => () => {},
    playPcm: async () => {},
    clearPlayback: () => {},
    close: async () => {},
  };
  const client = {
    audio: { open: async () => audioSession },
    subscribe: () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void>; release: () => Promise<void> };
      handle.ready = Promise.resolve();
      handle.release = async () => {};
      return handle;
    },
    rpc: async (contract: { name: string }, input: unknown) => {
      if (contract.name === "voice.snapshot.get") {
        return { state, memory: [], watchers: [], pending: [] };
      }
      if (contract.name === "voice.session.start") {
        state = { ...state, status: "listening", sessionId: "voice_0123456789ab" };
        return state;
      }
      if (contract.name === "voice.session.stop") {
        state = { ...state, status: "stopped", sessionId: null };
        return state;
      }
      if (contract.name === "voice.audio.push") {
        expect(input).toBeInstanceOf(Uint8Array);
        pushed.push(input as Uint8Array);
        return { accepted: true };
      }
      throw new Error(`unexpected rpc ${contract.name}`);
    },
  };
  return {
    controller: new DuplexVoiceController(client as never),
    capture: (pcm: Uint8Array) => captureListener?.(pcm),
    pushed,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Duplex client audio push", () => {
  it("sends one binary payload per unit and only the header while muted", async () => {
    const { controller, capture, pushed } = createHarness();
    await controller.start();
    const pcm = new Uint8Array(32000);
    pcm.fill(7);
    capture(pcm);
    await flush();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toBeInstanceOf(Uint8Array);
    const normal = decodeAudioPush(pushed[0]!);
    expect(normal.sessionId).toBe("voice_0123456789ab");
    expect(normal.silent).toBe(false);
    expect(normal.pcm?.byteLength).toBe(32000);
    expect(normal.pcm?.[0]).toBe(7);

    controller.toggleMuted();
    capture(new Uint8Array(32000));
    await flush();
    expect(pushed).toHaveLength(2);
    const silent = decodeAudioPush(pushed[1]!);
    expect(silent).toEqual({
      sessionId: "voice_0123456789ab",
      silent: true,
      pcm: null,
    });
    expect(pushed[1]!.byteLength).toBe(20);
    await controller.stop();
  });
});
