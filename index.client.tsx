import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { DuplexVoiceController } from "./client/controller";
import { DuplexVoiceScreen } from "./client/voice";

function VoiceItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="AudioLines"
      active={currentScreen?.screenId === "voice"}
      onPress={() => openScreen({ screenId: "voice" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const controller = new DuplexVoiceController(client);
  const Screen = (props: PluginScreenProps) => (
    <DuplexVoiceScreen {...props} controller={controller} />
  );
  const removeScreen = client.addScreen({ id: "voice", title: "Duplex Voice", Component: Screen });
  const removeSidebarItem = client.addSidebarHeaderItem({
    id: "voice",
    title: "Duplex Voice",
    Component: VoiceItem,
  });
  return () => {
    removeSidebarItem?.();
    removeScreen?.();
    controller.dispose();
  };
}
