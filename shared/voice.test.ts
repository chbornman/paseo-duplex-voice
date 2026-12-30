import { describe, expect, it } from "vitest";
import {
  AUDIO_UNIT_BYTES,
  MAX_AUDIO_PUSH_BYTES,
  decodeAudioPush,
  encodeAudioPush,
  voiceAudioPushRpc,
} from "./voice";

describe("audio push wire format", () => {
  const sessionId = "voice_0123456789ab";

  it("carries a full unit in one binary payload with only a 20-byte header", () => {
    const pcm = new Uint8Array(AUDIO_UNIT_BYTES);
    for (let index = 0; index < pcm.length; index += 1) pcm[index] = index & 0xff;
    const payload = encodeAudioPush({ sessionId, pcm });
    expect(payload.byteLength).toBe(AUDIO_UNIT_BYTES + 2 + sessionId.length);
    expect(payload.byteLength).toBe(32020);

    const decoded = decodeAudioPush(payload);
    expect(decoded.sessionId).toBe(sessionId);
    expect(decoded.silent).toBe(false);
    expect(decoded.pcm?.byteLength).toBe(AUDIO_UNIT_BYTES);
    expect(Array.from(decoded.pcm ?? [])).toEqual(Array.from(pcm));
  });

  it("sends only the header while muted and lets the server expand silence", () => {
    const payload = encodeAudioPush({ sessionId, silent: true });
    expect(payload.byteLength).toBe(20);
    expect(decodeAudioPush(payload)).toEqual({ sessionId, silent: true, pcm: null });
  });

  it("accepts the encoded payload as the whole binary RPC input", () => {
    const payload = encodeAudioPush({ sessionId, pcm: new Uint8Array(32000) });
    expect(voiceAudioPushRpc.input.parse(payload)).toBe(payload);
    expect(voiceAudioPushRpc.input.safeParse(new Uint8Array(MAX_AUDIO_PUSH_BYTES + 1)).success).toBe(
      false,
    );
  });

  it("rejects malformed audio push headers", () => {
    expect(() => encodeAudioPush({ sessionId: "", pcm: new Uint8Array(2) })).toThrow(
      "invalid audio push session id",
    );
    expect(() => encodeAudioPush({ sessionId, pcm: new Uint8Array(0) })).toThrow(
      "audio push PCM is empty",
    );
    expect(() => encodeAudioPush({ sessionId, pcm: new Uint8Array(AUDIO_UNIT_BYTES + 4) })).toThrow(
      "exceeds one unit",
    );
    expect(() =>
      encodeAudioPush({ sessionId, silent: true, pcm: new Uint8Array(2) }),
    ).toThrow("silent audio push must not carry PCM");

    const silent = encodeAudioPush({ sessionId, silent: true });
    const withTrailingPcm = new Uint8Array(silent.length + 2);
    withTrailingPcm.set(silent);
    expect(() => decodeAudioPush(withTrailingPcm)).toThrow("must not carry PCM");

    const badFlags = encodeAudioPush({ sessionId, silent: true });
    badFlags[1 + sessionId.length] = 2;
    expect(() => decodeAudioPush(badFlags)).toThrow("flags are invalid");

    const oddPcm = encodeAudioPush({ sessionId, pcm: new Uint8Array([1, 2]) });
    const oddPayload = new Uint8Array(oddPcm.length + 1);
    oddPayload.set(oddPcm);
    expect(() => decodeAudioPush(oddPayload)).toThrow("whole PCM16 samples");
    expect(() => decodeAudioPush(new Uint8Array([0]))).toThrow("too short");
    expect(() => decodeAudioPush(new Uint8Array([0, 0]))).toThrow("session id is empty");
  });
});
