# Duplex Voice

Talk to your Paseo sessions by voice through a full-duplex model. The plugin opens a live
microphone session, plays the model's spoken reply, and lets the model work with Paseo on your
behalf while you talk.

## What it does

- List active Paseo sessions, read their status or recent messages, and send them a message.
  The model decides when to message another session from what you say, and may briefly check a
  session's status first.
- Create a new Paseo session or close an existing one when you ask.
- Read pending questions and permission cards, render their options or actions, answer them, decide
  them, or dismiss them. Free-text and multi-select answers, plan implementation, and destructive
  tool approvals require a spoken read-back and an explicit yes before the response is sent.
- Read a session's todo list, inspect its queued messages, background work, and subagents, withdraw
  or promote queued messages, cancel a running turn, rename or label a session, and change its
  model, mode, thinking option or provider (with confirmation).
- Navigate the Paseo client: open a session, workspace, terminal, panel, screen or plugin settings;
  list workspaces and terminals.
- Work with workspaces, projects, scripts and schedules: list projects, scripts, schedules and
  schedule logs; edit workspace metadata, archive or restore a workspace, add or remove a project,
  start or stop scripts, and create, pause, resume, delete or run a schedule once. Changes are
  confirmation-gated where they affect running work or remove state.
- List, read, create, rename and kill terminals. Creating a terminal with a command and killing a
  terminal require confirmation; there is no arbitrary terminal input tool.
- Remember durable notes between voice conversations, recall them, and forget them by ID.
- Watch a Paseo session for an assistant message, a completed turn, or an idle transition, and
  notify you when it happens. Notifications appear in Paseo and in the plugin's Duplex Voice
  screen, and remain queued for the model's next voice session.
- Speak with the server's default English voice, or with extra English reference clips supplied
  under the plugin data directory.
- Prompts sent by Duplex Voice are attributed to the plugin service account and appear with a
  Duplex Voice label and Plugin badge on clients that include the plugin prompt attribution patch.

## How it works

The plugin server connects to a MiniCPM realtime WebSocket endpoint (`ws://127.0.0.1:8000/v1/realtime`
by default, or `PASEO_DUPLEX_VOICE_ENDPOINT` when set), streams mono PCM16 microphone audio in
one-second units, and sends the model's audio and transcript back to the Paseo client. The plugin
runs the model's tool calls through the Paseo SDK with the plugin's service account, and stores
memory, watches, pending events and preferences in its plugin data directory as JSON.

The plugin needs the Paseo client build with the plugin audio API (`client.audio`). Without the
audio API the Duplex Voice screen explains that the build is missing it.

## Setup

- Point the plugin at a reachable MiniCPM realtime server. On the Duplex Voice screen, enter a
  `ws://` local endpoint or a `wss://` cloud endpoint under Model endpoint and save it. The
  default is `ws://127.0.0.1:8000/v1/realtime`, or the `PASEO_DUPLEX_VOICE_ENDPOINT` environment
  variable when set. Endpoint changes take effect on the next voice session.
- English is the only voice language offered for now. The server's default English voice works
  without extra setup. To use another English-sounding voice, place a reference WAV at
  `<PASEO_HOME>/plugin-data/paseo-duplex-voice/voices/<name>.wav` and pick that name in the voice
  selector; `default` uses the server's reference clip.
- Duplex Voice runs as a global voice session from its own screen; it does not replace the
  composer's built-in voice button.

## Permissions, data and limits

- Microphone capture starts only when you press Start duplex voice. Audio is streamed to the
  configured model endpoint.
- The plugin server runs unsandboxed on the daemon host and can use the Paseo tools listed above.
- Memory, watches and pending notifications are stored on the daemon host in the plugin data
  directory.
- Read-only tools run immediately. Sending, creating and closing sessions follow the model's
  judgment without a separate approval prompt. Any action marked as needing confirmation returns a
  pending action and only runs after the user explicitly confirms it by voice.
- Only one voice session runs at a time. Changing the voice, style or endpoint takes effect on the
  next session; the endpoint field is locked while a session is active. Watch alerts arrive as
  Paseo notifications and stay in the pending list until you dismiss them; they are not spoken in
  the middle of an active session.
- Your own speech is not transcribed or stored by the duplex server. The transcript in the
  Duplex Voice screen is the model's spoken reply.
