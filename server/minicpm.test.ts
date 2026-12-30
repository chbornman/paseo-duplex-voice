import { describe, expect, it } from "vitest";
import { AUDIO_UNIT_BYTES } from "../shared/voice";
import { buildAudioAppendEvent } from "./minicpm";

describe("MiniCPM audio append", () => {
  it("sends one 32 KB unit in one JSON append event", () => {
    const unit = new Uint8Array(AUDIO_UNIT_BYTES);
    for (let index = 0; index < unit.length; index += 1) unit[index] = (index * 7) & 0xff;
    const raw = buildAudioAppendEvent(unit, 3, 3000);
    const event = JSON.parse(raw) as {
      type: string;
      event_id: string;
      audio: string;
      sglang: { seq: number; t_start_ms: number };
    };
    expect(event.type).toBe("input_audio_buffer.append");
    expect(event.event_id).toBe("audio-3");
    expect(event.sglang).toEqual({ seq: 3, t_start_ms: 3000 });
    expect(Buffer.from(event.audio, "base64").byteLength).toBe(AUDIO_UNIT_BYTES);
    expect(Buffer.compare(Buffer.from(event.audio, "base64"), Buffer.from(unit))).toBe(0);
    // Base64 is required by the text-only MiniCPM protocol; 42,770 bytes is its floor for one
    // 32,000-byte unit. The old 25-frame form added about 2.4 KB of repeated JSON envelopes.
    expect(raw.length).toBeLessThan(42_800);
  });
});
