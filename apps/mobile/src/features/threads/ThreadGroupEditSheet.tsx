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
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ProjectIconGlyphView } from "../../components/ProjectFavicon";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { projectIconColorClassNames } from "../../lib/projectIcon";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

function useGroupIcon(id: string) {
  return useAtomValue(mobilePreferencesAtom, (state) => {
    const icons = AsyncResult.isSuccess(state) ? state.value.threadGroupIcons : undefined;
    return icons && Object.hasOwn(icons, id) ? icons[id] : undefined;
  });
}

export function ThreadGroupTint({ id }: { readonly id: string }) {
  const icon = useGroupIcon(id);
  const enabled = useAtomValue(
    mobilePreferencesAtom,
    (prefs) => AsyncResult.isSuccess(prefs) && prefs.value.sidebarThreadGroupTint,
  );
  return enabled && icon && icon.kind !== "emoji" ? (
    <View
      pointerEvents="none"
      className={`absolute -inset-x-2 -inset-y-1 rounded-lg ${projectIconColorClassNames(icon.color).background}`}
    />
  ) : null;
}

export function ThreadGroupIcon({ id }: { readonly id: string }) {
  const icon = useGroupIcon(id);
  return icon ? <GroupGlyph icon={icon} size={18} /> : null;
}

function GroupGlyph({ icon, size }: { icon: ProjectIconOverride; size: number }) {
  if (icon.kind !== "lucide") return <ProjectIconGlyphView glyph={icon} size={size} />;
  const name = groupIconSymbols.find((entry) => entry.name === icon.name)?.symbol ?? "folder";
  return (
    <SymbolView
      name={name}
      size={size}
      tintColorClassName={projectIconColorClassNames(icon.color).tint}
    />
  );
}

export function ThreadGroupEditSheet({ route }: StaticScreenProps<ThreadGroup>) {
  const loaded = useAtomValue(mobilePreferencesAtom, (prefs) => AsyncResult.isSuccess(prefs));
  const icon = useGroupIcon(route.params.id);
  return loaded ? <GroupEditor key={route.params.id} group={route.params} icon={icon} /> : null;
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
  const gt = useGT();
  const save = useAtomCommand(saveMobilePreferences);
  const submit = async () => {
    if (disabled) return;
    setSaving(true);
    const result = await save({
      transform: (current) => ({
        threadGroupIcons: savedGroupIcons(current.threadGroupIcons, group.id, next),
      }),
    });
    setSaving(false);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
    } else setFailed(true);
  };
  const modes = [
    { value: "lucide", label: gt`Icon` },
    { value: "emoji", label: gt`Emoji` },
    { value: "monogram", label: gt`Monogram` },
  ] as const;
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide" ? gt`Search` : draft.mode === "emoji" ? gt`Emoji` : gt`Letters`;
  const inputStyle = "min-h-12 rounded-xl bg-subtle px-4 text-base";
  const names = filterGroupIconSymbols(search, m);
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`Group icon`}
          onCancel={() => navigation.goBack()}
          confirm={{
            label: gt`Save`,
            disabled,
            onPress: () => void submit(),
          }}
        />
      }
      footer={
        draft.mode !== "lucide" || draft.iconName ? (
          <Button
            fullWidth
            tone="text"
            label={gt`Remove icon`}
            onPress={() => setDraft({ ...draft, mode: "lucide", iconName: undefined })}
          />
        ) : null
      }
    >
      <View className="flex-row items-center gap-3">
        {next ? <GroupGlyph icon={next} size={28} /> : null}
        <AppText
          className="min-w-0 flex-1 text-base font-che-medium text-foreground"
          numberOfLines={1}
        >
          {group.name}
        </AppText>
      </View>
      <AppText className="text-sm text-foreground-muted">{gt`This icon is saved on this device.`}</AppText>
      {failed ? (
        <AppText
          accessibilityRole="alert"
          className="text-sm text-destructive"
        >{gt`Could not save the group icon.`}</AppText>
      ) : null}
      {next === null ? (
        <AppText className="text-sm text-foreground-muted">
          {draft.mode === "emoji" ? gt`Enter one emoji.` : gt`Enter one or two letters or numbers.`}
        </AppText>
      ) : null}
      <SegmentedControl
        options={modes}
        selected={draft.mode}
        onSelect={(mode) => setDraft({ ...draft, mode })}
      />
      <AppTextInput
        key={draft.mode}
        className={inputStyle}
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel={inputLabel}
        placeholder={inputLabel}
        value={draft.mode === "lucide" ? search : draft[field]}
        onChangeText={(value) =>
          draft.mode === "lucide" ? setSearch(value) : setDraft({ ...draft, [field]: value })
        }
      />
      {draft.mode !== "emoji" ? (
        <View className="flex-row flex-wrap">
          {ProjectIconColor.literals.map((color) => (
            <Pressable
              key={color}
              accessibilityRole="button"
              accessibilityLabel={m(groupIconColorLabels[color])}
              accessibilityState={{ selected: draft.color === color }}
              className="size-[44px] items-center justify-center"
              onPress={() =>
                setDraft({ ...draft, color, iconName: draft.iconName ?? "folder-code" })
              }
            >
              <SymbolView
                name={draft.color === color ? "checkmark.circle.fill" : "circle.fill"}
                size={28}
                tintColorClassName={projectIconColorClassNames(color).tint}
              />
            </Pressable>
          ))}
        </View>
      ) : null}
      {draft.mode === "lucide" ? (
        <View className="flex-row flex-wrap">
          {names.length === 0 ? (
            <AppText className="text-sm text-foreground-muted">{gt`No results`}</AppText>
          ) : null}
          {names.map(({ name, label }) => (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityLabel={m(label)}
              accessibilityState={{ selected: draft.iconName === name }}
              className={
                draft.iconName === name
                  ? "size-[44px] items-center justify-center rounded-xl bg-subtle"
                  : "size-[44px] items-center justify-center"
              }
              onPress={() => setDraft({ ...draft, iconName: name })}
            >
              <GroupGlyph icon={{ kind: "lucide", name, color: draft.color }} size={22} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </FitSheet>
  );
}
