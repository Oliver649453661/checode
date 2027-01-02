import { useAtomValue } from "@effect/atom-react";
import { ProjectIconColor, type ProjectIconOverride, type ThreadGroup } from "@cheche/contracts";
import {
  groupIconEdit,
  filterGroupIconSymbols,
  groupIconColorLabels,
  groupIconDraft,
  groupIconSymbols,
  savedGroupIcons,
} from "@cheche/client-runtime/state/thread-groups";
import { useState } from "react";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ThreadGroupGlyph } from "../../ui/ProjectFavicon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { PROJECT_ICON_COLORS, useTheme } from "../../ui/theme.ts";

function useGroupIcon(id: string) {
  return useAtomValue(preferencesAtom, ({ threadGroupIcons }) =>
    Object.hasOwn(threadGroupIcons, id) ? threadGroupIcons[id] : undefined,
  );
}

export function ThreadGroupTint({ id }: { readonly id: string }) {
  const icon = useGroupIcon(id);
  const enabled = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  return enabled && icon && icon.kind !== "emoji" ? (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", left: 6, right: 6, top: 0, bottom: 0 }}
      style={{ cornerRadius: 10, background: PROJECT_ICON_COLORS[icon.color] + "1a" }}
    />
  ) : null;
}

export function ThreadGroupIcon({ id }: { readonly id: string }) {
  const icon = useGroupIcon(id);
  return icon ? <GroupGlyph icon={icon} size={18} /> : null;
}

function GroupGlyph({ icon, size }: { icon: ProjectIconOverride; size: number }) {
  if (icon.kind !== "lucide") return <ThreadGroupGlyph icon={icon} size={size} />;
  const name = groupIconSymbols.find((entry) => entry.name === icon.name)?.symbol ?? "folder";
  return <Icon name={name} size={size} color={PROJECT_ICON_COLORS[icon.color]} />;
}

const tile = { width: 44, height: 44, justifyContent: "center", alignItems: "center" } as const;
const grid = { flexDirection: "row", flexWrap: "wrap" } as const;

export function ThreadGroupEditSheet() {
  const group = useRoute().params as DetailRoutes["ThreadGroupEdit"];
  const loaded = useAtomValue(preferencesLoadedAtom);
  const icon = useGroupIcon(group.id);
  return loaded ? <GroupEditor key={group.id} group={group} icon={icon} /> : null;
}

function GroupEditor({
  group,
  icon,
}: {
  group: ThreadGroup;
  icon: ProjectIconOverride | undefined;
}) {
  const navigation = useNavigation();
  const m = useMessages();
  const [draft, setDraft] = useState(() => groupIconDraft(group, icon));
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const { next, disabled } = groupIconEdit(draft, saving);
  const theme = useTheme();
  const submit = async () => {
    if (disabled) return;
    setSaving(true);
    try {
      await savePreferences({
        threadGroupIcons: savedGroupIcons(readPreferences().threadGroupIcons, group.id, next),
      });
      if (navigation.isFocused()) navigation.goBack();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  const modes = [
    { value: "lucide", label: m(msg("Icon")) },
    { value: "emoji", label: m(msg("Emoji")) },
    { value: "monogram", label: m(msg("Monogram")) },
  ] as const;
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide"
      ? m(msg("Search"))
      : draft.mode === "emoji"
        ? m(msg("Emoji"))
        : m(msg("Letters"));
  const names = filterGroupIconSymbols(search, m);
  const tileButton = (title: string, selected: boolean, onPress: () => void) => (
    <MenuOverlay
      items={[]}
      onSelect={() => {}}
      onPress={onPress}
      accessibilityTitle={
        selected ? m(msg`${{ title }} (selected)`) : m(msg`${{ title }} (not selected)`)
      }
    />
  );
  const inputStyle = { background: theme.inputBackground, cornerRadius: 12 };
  return (
    <ScrollPage gap={14} paddingHorizontal={20} paddingTop={16} paddingBottom={32}>
      <View
        layout={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12 }}
        style={inputStyle}
      >
        {next ? <GroupGlyph icon={next} size={28} /> : null}
        <Text
          layout={{ flex: 1, paddingVertical: 12 }}
          fontSize={16}
          color={theme.foreground}
          numberOfLines={1}
        >
          {group.name}
        </Text>
      </View>
      <Text color={theme.muted} fontSize={14}>
        {m(msg("This icon is saved on this device."))}
      </Text>
      {failed ? (
        <Text color={theme.danger} fontSize={14}>
          {m(msg("Could not save the group icon."))}
        </Text>
      ) : null}
      {next === null ? (
        <Text color={theme.muted} fontSize={14}>
          {draft.mode === "emoji"
            ? m(msg("Enter one emoji."))
            : m(msg("Enter one or two letters or numbers."))}
        </Text>
      ) : null}
      <SegmentedControl
        options={modes}
        selected={draft.mode}
        onSelect={(mode) => setDraft({ ...draft, mode })}
      />
      <View layout={{ paddingHorizontal: 12 }} style={inputStyle}>
        <TextInput
          key={draft.mode}
          layout={{ height: 48 }}
          placeholder={inputLabel}
          defaultValue={draft.mode === "lucide" ? search : draft[field]}
          onTextChanged={({ text }) =>
            draft.mode === "lucide" ? setSearch(text) : setDraft({ ...draft, [field]: text })
          }
        />
      </View>
      {draft.mode !== "emoji" ? (
        <View layout={grid}>
          {ProjectIconColor.literals.map((color) => (
            <View key={color} layout={tile}>
              <View
                layout={{
                  width: 32,
                  height: 32,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: draft.color === color ? 2 : 0,
                }}
                style={{ borderColor: PROJECT_ICON_COLORS[color], cornerRadius: 16 }}
              >
                <View
                  layout={{ width: 24, height: 24 }}
                  style={{ cornerRadius: 12, background: PROJECT_ICON_COLORS[color] }}
                />
              </View>
              {tileButton(m(groupIconColorLabels[color]), draft.color === color, () =>
                setDraft({ ...draft, color, iconName: draft.iconName ?? "folder-code" }),
              )}
            </View>
          ))}
        </View>
      ) : null}
      {draft.mode === "lucide" ? (
        <View layout={grid}>
          {names.length === 0 ? (
            <Text color={theme.muted} fontSize={14}>
              {m(msg("No results"))}
            </Text>
          ) : null}
          {names.map(({ name, label }) => (
            <View key={name} layout={tile} style={draft.iconName === name ? inputStyle : {}}>
              <GroupGlyph icon={{ kind: "lucide", name, color: draft.color }} size={22} />
              {tileButton(m(label), draft.iconName === name, () =>
                setDraft({ ...draft, iconName: name }),
              )}
            </View>
          ))}
        </View>
      ) : null}
      {draft.mode !== "lucide" || draft.iconName ? (
        <Button
          fullWidth
          tone="text"
          label={m(msg("Remove icon"))}
          onPress={() => setDraft({ ...draft, mode: "lucide", iconName: undefined })}
        />
      ) : null}
      <Button label={m(msg("Save"))} fullWidth disabled={disabled} onPress={() => void submit()} />
      <Button label={m(msg("Cancel"))} tone="text" onPress={() => navigation.goBack()} />
    </ScrollPage>
  );
}
