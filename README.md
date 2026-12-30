# Duplex Voice

A Paseo plugin that adds a global full-duplex voice session. Talk to MiniCPM-o through Paseo's
microphone and speaker and let the model work with Paseo sessions, questions, permissions, tasks,
navigation, workspaces, scripts, schedules and terminals.

See [OVERVIEW.md](OVERVIEW.md) for the feature list, safety rules, endpoint setup, voice reference
clips and data handling, and [WIRE_EFFICIENCY.md](WIRE_EFFICIENCY.md) for the audio byte budget.

## Requirements

- A Paseo build with the plugin client audio API (`client.audio`). The plugin screen explains when
  a build does not expose it.
- A MiniCPM-o realtime WebSocket endpoint, such as `ws://127.0.0.1:8000/v1/realtime` locally or a
  `wss://` cloud endpoint. Set it on the Duplex Voice screen or with
  `PASEO_DUPLEX_VOICE_ENDPOINT`.
- For prompt attribution in timelines, a Paseo build with plugin service-account prompt authors.

## Development

```sh
npm install
npm test
npm run typecheck
```

The server plugin lives in `index.server.ts` and `server/`; the client screen and controller live in
`client/`; shared RPC and settings contracts live in `shared/`. The plugin keeps state under
`<PASEO_HOME>/plugin-data/paseo-duplex-voice/`.
