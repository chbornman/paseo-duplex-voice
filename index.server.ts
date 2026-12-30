import type { PluginServerContext } from "@getpaseo/plugin/server";
import { VoiceController } from "./server/voice-controller";
import { duplexSettings } from "./shared/settings";
import {
  AUDIO_UNIT_BYTES,
  decodeAudioPush,
  voiceAudioPushRpc,
  voiceCommandResultRpc,
  voiceEventsSubscription,
  voiceMemoryForgetRpc,
  voiceMemoryRememberRpc,
  voicePendingAckRpc,
  voiceSessionStartRpc,
  voiceSessionStopRpc,
  voiceSnapshotRpc,
  voiceWatchCancelRpc,
  voiceWatchCreateRpc,
} from "./shared/voice";

export default async function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(duplexSettings);
  const controller = new VoiceController(server, settings);
  await controller.init();

  server.handle(voiceSessionStartRpc, async (input) => controller.start(input));
  server.handle(voiceSessionStopRpc, async () => controller.stop());
  server.handle(voiceAudioPushRpc, (input) => {
    const { sessionId, silent, pcm } = decodeAudioPush(input);
    return controller.pushUnit(
      sessionId,
      silent ? new Uint8Array(AUDIO_UNIT_BYTES) : pcm!,
    );
  });
  server.handle(voiceSnapshotRpc, () => controller.snapshot());
  server.handle(voiceCommandResultRpc, (input) => controller.ackCommand(input));
  server.handle(voiceMemoryRememberRpc, (input) =>
    controller.remember(input.text, input.tags ?? []),
  );
  server.handle(voiceMemoryForgetRpc, async (input) => ({
    removed: await controller.forget(input.id),
  }));
  server.handle(voiceWatchCreateRpc, async (input) => ({
    ...(await controller.createWatch(input.target, input.condition, input.note ?? "")),
  }));
  server.handle(voiceWatchCancelRpc, async (input) => ({
    removed: await controller.cancelWatch(input.id),
  }));
  server.handle(voicePendingAckRpc, async (input) => ({
    removed: await controller.ackPending(input.id),
  }));
  server.handle(voiceEventsSubscription, (_input, { push, signal }) => {
    const listener = (event: Parameters<Parameters<typeof controller.subscribe>[0]>[0]) => {
      void push(event).catch((error) => {
        console.error("[paseo-duplex-voice] subscription push failed", error);
      });
    };
    const unsubscribe = controller.subscribe(listener);
    signal.addEventListener("abort", unsubscribe, { once: true });
    return () => {
      unsubscribe();
    };
  });

  return async () => {
    await controller.cleanup();
  };
}
