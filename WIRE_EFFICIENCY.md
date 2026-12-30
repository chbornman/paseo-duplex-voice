# Wire efficiency audit

This is the byte budget for one active Duplex Voice session. Audio is mono PCM16: microphone
input is 16 kHz (32,000 bytes/s) and model output is 24 kHz (48,000 bytes/s while speaking).
Real-time full-duplex needs one native unit (1 s) at a time; batching or transcoding would trade
latency or compatibility, so the audit focuses on removing avoidable encoding and framing.

## Measured budget

| Path | Before | Now | Floor and notes |
| --- | --- | --- | --- |
| Client to plugin server, microphone | 42.7 KB/s JSON RPC with base64 (`pcmBase64`) | 32.02 KB/s binary RPC input | 32 KB/s raw PCM. Paseo carries a whole `Uint8Array` RPC input as one binary plugin frame; the 20-byte header is 1 byte length, 18-byte session id, 1 byte flags. |
| Client to plugin server, muted | 42.7 KB/s (client filled the unit with zeros) | 20 B/s request (about 0.1 KB/s with RPC framing) | The silent flag tells the server to expand the unit to 32 KB of zeros locally, so only the header crosses the client link. |
| Plugin server to MiniCPM, microphone | 45.3 KB/s: 25 JSON `input_audio_buffer.append` frames per unit | 42.77 KB/s: one JSON append per unit | 42,668 bytes is the base64 floor for 32,000 raw bytes. The MiniCPM realtime server rejects binary WebSocket frames and requires base64 PCM16 in JSON, so 42.77 KB/s is its protocol minimum. One append removes 24 WebSocket frames and about 2.4 KB of repeated JSON envelope each second. |
| MiniCPM to plugin server, reply audio | 64 KB/s base64 JSON while speaking + envelope | unchanged | 48 KB/s raw PCM encoded by MiniCPM as base64 JSON; text-only protocol, outside the plugin. Measured deltas are 28 KB to 64 KB of base64 each (about 0.4 to 1.0 s of audio), so framing is negligible. |
| Plugin server to client, reply audio | raw PCM binary subscription events | unchanged | 48 KB/s while speaking, no base64 or JSON. One binary subscription frame per MiniCPM delta. |
| Volume meter | local UI state only | local UI state only | Never crosses the wire. UI renders are throttled to 80 ms unless the level changes by 0.08. |
| State and transcript | JSON subscription events | JSON subscription events | About 0.4 KB/s state while a session runs, transcript deltas while speaking, and occasional tool calls and results. Tool definitions and instructions are about 55 KB once at session start. |

## Why the remaining bytes stay

- **PCM16 on both audio hops**: MiniCPM-o's realtime contract advertises PCM16 input at 16 kHz and
  output at 24 kHz. Switching to a compressed codec would need an encoder and decoder on the client
  and daemon or a MiniCPM protocol change, and would add latency and dependencies for little gain
  on a local LAN link.
- **Base64 only where MiniCPM requires it**: the MiniCPM server explicitly rejects binary frames
  (`binary frames are unsupported`). Client to daemon uses binary plugin RPC, and daemon to client
  uses binary subscription events, so base64 appears only on the MiniCPM hop.
- **Silence flag only for explicit mute**: detecting silence by VAD would risk dropping quiet
  speech and changing model behavior. The mute button is an explicit user action and carries the
  same silence semantics as before.
- **One append per 1 s unit**: SGLang-Omni accepts any PCM length whose sequence and media time are
  contiguous. The 25-frame form was a leftover from browser capture chunks, not a server
  requirement; one append produces the same model unit and timing.

## Verification

- `shared/voice.test.ts` asserts header sizes, round trips, mute silence, schema acceptance and
  malformed input rejection.
- `server/minicpm.test.ts` asserts one append per unit, payload size and the base64 floor.
- `client/controller.test.ts` asserts normal units go as binary RPC input and muted units send
  only the 20-byte header.
- Live desktop test with the combined Paseo build: workspace, navigation, attribution and mute
  flows completed on the binary audio path.
- Daemon plugin RPC connection churn is a separate transport cost tracked in Paseo core, not part
  of this byte budget.
