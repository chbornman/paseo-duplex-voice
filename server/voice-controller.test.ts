import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginSettings, PluginSettingsState } from "@getpaseo/plugin/server";
import { duplexSettings } from "../shared/settings";
import { VoiceController } from "./voice-controller";
type SettingsSchema = typeof duplexSettings.schema;

let home: string | null = null;
const previousEndpointEnv = process.env.PASEO_DUPLEX_VOICE_ENDPOINT;

afterEach(async () => {
  if (previousEndpointEnv === undefined) delete process.env.PASEO_DUPLEX_VOICE_ENDPOINT;
  else process.env.PASEO_DUPLEX_VOICE_ENDPOINT = previousEndpointEnv;
  if (home) {
    await rm(home, { recursive: true, force: true });
    home = null;
  }
});

function createFakeSettings(initialEndpoint = "") {
  let revision = "rev-1";
  let listener: ((state: PluginSettingsState<SettingsSchema>) => void | Promise<void>) | null =
    null;
  const state = (endpoint: string): PluginSettingsState<SettingsSchema> => ({
    status: "ready",
    revision,
    values: { endpoint },
  });
  let current = state(initialEndpoint);
  const settings: PluginSettings<SettingsSchema> = {
    read: async () => current,
    subscribe: (next) => {
      listener = next;
      return () => {
        if (listener === next) listener = null;
      };
    },
  };
  return {
    settings,
    emit(endpoint: string) {
      revision = `rev-${Number(revision.split("-")[1] ?? 1) + 1}`;
      current = state(endpoint);
      void listener?.(current);
    },
  };
}

function createFakeServer(dataDir: string) {
  return {
    dataDir,
    paseo: {},
    notifications: { send: vi.fn(async () => ({ status: "sent" })) },
  } as unknown as ConstructorParameters<typeof VoiceController>[0];
}

describe("VoiceController endpoint settings", () => {
  it("resolves the endpoint from host settings, environment, then the local default", async () => {
    home = await mkdtemp(path.join(tmpdir(), "duplex-controller-"));
    delete process.env.PASEO_DUPLEX_VOICE_ENDPOINT;
    const fake = createFakeSettings("wss://voice.example.com/v1/realtime");
    const controller = new VoiceController(createFakeServer(home), fake.settings);
    await controller.init();

    expect(controller.getState().endpoint).toBe("wss://voice.example.com/v1/realtime");
    expect(controller.getState().endpointDefault).toBe("ws://127.0.0.1:8000/v1/realtime");

    fake.emit("");
    expect(controller.getState().endpoint).toBe("ws://127.0.0.1:8000/v1/realtime");

    process.env.PASEO_DUPLEX_VOICE_ENDPOINT = " ws://127.0.0.1:9000/v1/realtime ";
    expect(controller.getState().endpointDefault).toBe("ws://127.0.0.1:9000/v1/realtime");
    expect(controller.getState().endpoint).toBe("ws://127.0.0.1:9000/v1/realtime");

    fake.emit("wss://cloud.example.com/v1/realtime");
    expect(controller.getState().endpoint).toBe("wss://cloud.example.com/v1/realtime");
    await controller.cleanup();
  });

  it("discovers English voice reference files from plugin data", async () => {
    home = await mkdtemp(path.join(tmpdir(), "duplex-controller-"));
    const voicesDir = path.join(home, "voices");
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(voicesDir, { recursive: true });
    await writeFile(path.join(voicesDir, "warm.wav"), "not-real-audio");
    await writeFile(path.join(voicesDir, "readme.txt"), "ignored");
    const controller = new VoiceController(createFakeServer(home), createFakeSettings().settings);
    await controller.init();
    expect(controller.getState().voices).toEqual(["default", "warm"]);
    await controller.cleanup();
  });
});
