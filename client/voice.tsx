import { useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { duplexSettings } from "../shared/settings";
import type { DuplexSnapshot, DuplexVoiceController } from "./controller";

export function DuplexVoiceScreen({
  theme,
  layout,
  navigation,
  controller,
}: PluginScreenProps & { controller: DuplexVoiceController }) {
  const [snap, setSnap] = useState<DuplexSnapshot>(() => controller.getSnapshot());
  const settings = useSettings(duplexSettings);
  const [endpointDraft, setEndpointDraft] = useState(snap.state.endpoint);

  useEffect(() => {
    void controller.init();
    setSnap(controller.getSnapshot());
    return controller.subscribe(() => setSnap(controller.getSnapshot()));
  }, [controller]);

  useEffect(() => {
    controller.attachNavigation(navigation ?? null);
    return () => controller.attachNavigation(null);
  }, [controller, navigation]);

  const {
    state,
    memory,
    watchers,
    pending,
    transcript,
    toolLog,
    volume,
    busy,
    error,
    voice,
    muted,
    style,
  } = snap;

  useEffect(() => {
    setEndpointDraft(state.endpoint);
  }, [state.endpoint]);
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      content: {
        padding: layout.compact ? 16 : 24,
        gap: 12,
      },
      title: { color: theme.colors.foreground, fontSize: 20, fontWeight: "600" as const },
      status: { color: theme.colors.foregroundMuted, fontSize: 14 },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      section: { gap: 6 },
      label: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" as const },
      body: { color: theme.colors.foreground, fontSize: 14 },
      card: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 12,
        gap: 6,
      },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      actionRow: {
        flexDirection: "row" as const,
        alignItems: "stretch" as const,
        gap: 8,
      },
      button: {
        flex: 1,
        paddingVertical: 12,
        paddingHorizontal: 16,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
      },
      stopButton: {
        flex: 1,
        paddingVertical: 12,
        paddingHorizontal: 16,
        borderRadius: 10,
        backgroundColor: theme.colors.statusDanger,
        alignItems: "center" as const,
      },
      muteButton: {
        paddingVertical: 12,
        paddingHorizontal: 16,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      muteButtonMuted: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.accentForeground, fontWeight: "600" as const },
      muteButtonText: { color: theme.colors.foreground, fontWeight: "600" as const },
      muteButtonTextMuted: {
        color: theme.colors.accentForeground,
        fontWeight: "600" as const,
      },
      chip: {
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      chipActive: {
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      chipText: { color: theme.colors.foreground, fontSize: 13 },
      chipTextActive: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      meterTrack: {
        height: 8,
        borderRadius: 4,
        overflow: "hidden" as const,
        backgroundColor: theme.colors.surface2,
      },
      meterFill: {
        height: 8,
        backgroundColor: theme.colors.accent,
        width: `${Math.min(100, Math.round(volume * 100))}%` as const,
      },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      hint: { color: theme.colors.foregroundMuted, fontSize: 11 },
      secondaryButton: {
        alignSelf: "flex-start" as const,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      secondaryButtonText: { color: theme.colors.foreground, fontSize: 13 },
      transcript: { minHeight: 90, maxHeight: 220 },
      smallButton: {
        alignSelf: "flex-start" as const,
        paddingVertical: 5,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      smallButtonText: { color: theme.colors.foreground, fontSize: 12 },
    }),
    [theme, layout.compact, volume],
  );

  const active =
    state.status === "listening" || state.status === "speaking" || state.status === "connecting";
  const voiceOptions = Array.from(
    new Set([...(state.voices ?? ["default"]), voice]),
  ).map((id) => ({ id, label: id === "default" ? "English (default)" : id }));
  const errorText = error ?? state.error;
  const hasAudioHost = controller.hasAudioHost;
  const settingsReady = settings.status === "ready";
  const savedEndpointOverride = settingsReady ? settings.values.endpoint : "";
  const endpointLocked = active || busy || settings.saving;
  const endpointChanged = endpointDraft.trim() !== state.endpoint;
  const endpointError =
    settings.saveError ??
    (settings.status === "invalid" || settings.status === "error" ? settings.error : null);

  const saveEndpoint = async (value: string) => {
    if (settings.status !== "ready") return;
    await settings.save({ ...settings.values, endpoint: value.trim() }, settings.revision);
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Duplex Voice</Text>
      <Text style={styles.status}>
        {state.status} · {state.unitsSent} units · voice={voice}
        {muted ? " · muted" : ""} · {snap.subscriptionStatus}
      </Text>
      {errorText ? <Text style={styles.error}>{errorText}</Text> : null}
      {!hasAudioHost ? (
        <Text style={styles.error}>
          This Paseo build does not expose the plugin audio API. Use a build with plugin audio
          support.
        </Text>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.label}>Voice (English)</Text>
        <View style={styles.row}>
          {voiceOptions.map((option) => {
            const selected = voice === option.id;
            return (
              <Pressable
                key={option.id}
                accessibilityRole="button"
                disabled={active || busy}
                style={selected ? styles.chipActive : styles.chip}
                onPress={() => controller.setVoice(option.id)}
              >
                <Text style={selected ? styles.chipTextActive : styles.chipText}>
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View style={styles.row}>
          {(["concise", "detailed"] as const).map((option) => {
            const selected = style === option;
            return (
              <Pressable
                key={option}
                accessibilityRole="button"
                disabled={active || busy}
                style={selected ? styles.chipActive : styles.chip}
                onPress={() => controller.setStyle(option)}
              >
                <Text style={selected ? styles.chipTextActive : styles.chipText}>
                  {option === "concise" ? "Concise" : "Detailed"}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View style={styles.meterTrack}>
          <View style={styles.meterFill} />
        </View>
        <View style={styles.actionRow}>
          <Pressable
            accessibilityRole="button"
            disabled={!hasAudioHost || busy}
            style={active ? styles.stopButton : styles.button}
            onPress={() => {
              if (active) void controller.stop();
              else void controller.start().catch(() => undefined);
            }}
          >
            <Text style={styles.buttonText}>
              {busy ? "Please wait..." : active ? "Stop duplex voice" : "Start duplex voice"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !active || busy, selected: muted }}
            disabled={!active || busy}
            style={[styles.muteButton, muted ? styles.muteButtonMuted : null]}
            onPress={() => controller.toggleMuted()}
          >
            <Text style={muted ? styles.muteButtonTextMuted : styles.muteButtonText}>
              {muted ? "Unmute" : "Mute"}
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>Model endpoint</Text>
        <TextInput
          value={endpointDraft}
          onChangeText={setEndpointDraft}
          editable={!endpointLocked}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          placeholder={state.endpointDefault}
          accessibilityLabel="Model endpoint"
          style={styles.input}
        />
        <Text style={styles.hint}>
          {active || busy ? "Stop the voice session to change it. " : ""}
          Use ws:// for a local model or wss:// for a cloud instance. Applies to the next voice
          session.
        </Text>
        {endpointError ? <Text style={styles.error}>{endpointError}</Text> : null}
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={!settingsReady || endpointLocked || !endpointChanged}
            style={styles.secondaryButton}
            onPress={() => void saveEndpoint(endpointDraft)}
          >
            <Text style={styles.secondaryButtonText}>
              {settings.saving ? "Saving..." : "Save endpoint"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={endpointLocked || !savedEndpointOverride}
            style={styles.secondaryButton}
            onPress={() => void settings.reset()}
          >
            <Text style={styles.secondaryButtonText}>Use default</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>Transcript</Text>
        <ScrollView style={styles.transcript}>
          <Text style={styles.body}>{transcript || "No speech yet."}</Text>
        </ScrollView>
      </View>

      {toolLog.length > 0 ? (
        <View style={styles.card}>
          <Text style={styles.label}>Recent tools</Text>
          {toolLog.map((line, index) => (
            <Text key={index} style={styles.body}>
              {line}
            </Text>
          ))}
        </View>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.label}>Pending notifications ({pending.length})</Text>
        {pending.length === 0 ? <Text style={styles.body}>None.</Text> : null}
        {pending.map((event) => (
          <View key={event.id} style={styles.section}>
            <Text style={styles.body}>
              {event.title}: {event.body}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={styles.smallButton}
              onPress={() => void controller.dismissPending(event.id)}
            >
              <Text style={styles.smallButtonText}>Dismiss</Text>
            </Pressable>
          </View>
        ))}
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>Session watches ({watchers.length})</Text>
        {watchers.length === 0 ? <Text style={styles.body}>None.</Text> : null}
        {watchers.map((watcher) => (
          <Text key={watcher.id} style={styles.body}>
            {watcher.targetName} ({watcher.targetId}) · {watcher.condition}
            {watcher.note ? ` · ${watcher.note}` : ""}
          </Text>
        ))}
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>Remembered notes ({memory.length})</Text>
        {memory.length === 0 ? <Text style={styles.body}>None.</Text> : null}
        {memory.slice(-12).map((entry) => (
          <Text key={entry.id} style={styles.body}>
            [{entry.id}] {entry.text}
          </Text>
        ))}
      </View>
    </ScrollView>
  );
}
