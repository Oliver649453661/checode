import { plainTypedText } from "@cheche/client-runtime/typed-text";
import { useGT } from "gt-react-native";
import { useRef, type ReactNode } from "react";
import { Platform, Pressable, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import {
  AppText,
  AppTextInput,
  PLAIN_INPUT_CLASS_NAME,
  PLAIN_INPUT_LINE_STYLE,
} from "../../../components/ui/AppText";
import type { AppBarSearch } from "../../../components/ui/AppBar.types";
import { type ListRowContentProps } from "../../../components/ui/ListRowLayout";
import { RadioIndicator } from "../../../components/ui/RadioIndicator";
import { RowPressable } from "../../../components/ui/RowPressable";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { useSearchToolbarInset } from "../../../components/ui/useBarInset";
import { scaledTypographyLineHeight } from "../../../lib/appearancePreferences";
import { cn } from "../../../lib/cn";
import { MOBILE_SHAPE } from "../../../lib/designTokens";
import { MOBILE_TYPOGRAPHY } from "../../../lib/typography";

export const SETTINGS_LIST_SECTION_RADIUS =
  Platform.OS === "android" ? MOBILE_SHAPE.group.android : MOBILE_SHAPE.group.ios;

/** Matches ListSection two-line row height so dragged rows stay aligned across font sizes. */
export function deriveTwoLineRowHeight(input: {
  readonly baseFontSize: number;
  readonly fontScale: number;
}): number {
  const lines =
    scaledTypographyLineHeight(MOBILE_TYPOGRAPHY.body, input.baseFontSize) +
    scaledTypographyLineHeight(MOBILE_TYPOGRAPHY.footnote, input.baseFontSize);
  return Math.max(60, Math.ceil(lines * input.fontScale) + 20);
}

/** Bottom padding that clears the search toolbar and system safe area. */
export function useSearchListBottomInset(search: AppBarSearch | undefined): number {
  const insets = useSafeAreaInsets();
  const toolbar = useSearchToolbarInset(search);
  return toolbar + (Platform.OS === "ios" ? 18 : Math.max(insets.bottom, 18) + 18);
}

export interface SettingsRowLayoutProps extends ListRowContentProps {
  readonly oneLine?: boolean;
  readonly problem?: string | undefined;
}

export function SettingsRowLayout({
  icon,
  leading,
  mark,
  label,
  description,
  detail,
  meta,
  disabled,
  oneLine,
  problem,
  accessory,
  tone = "default",
}: SettingsRowLayoutProps & {
  readonly accessory?: ReactNode;
  readonly tone?: "default" | "danger";
}) {
  const { fontScale } = useWindowDimensions();
  const stackDetail = fontScale >= 1.5;
  const lineCount = oneLine ? 1 : undefined;
  const secondary = problem ?? description;
  const secondaryClass = problem ? "text-danger-foreground" : "text-foreground-muted";
  return (
    <View
      className={cn(
        "min-h-14 flex-row items-center gap-3 px-4 py-3",
        secondary && "min-h-18",
        disabled && "opacity-45",
      )}
    >
      {icon ? (
        <View className="size-6 items-center justify-center">
          <SymbolView
            name={icon}
            size={Platform.OS === "android" ? 24 : 22}
            tintColorClassName={tone === "danger" ? "accent-danger-foreground" : "accent-icon"}
            type="monochrome"
            weight="regular"
          />
        </View>
      ) : leading ? (
        <View className="size-6 items-center justify-center">{leading}</View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-center gap-1.5">
          {mark}
          <AppText
            textRole="body"
            numberOfLines={lineCount}
            className={cn(
              "shrink",
              tone === "danger" ? "text-danger-foreground" : "text-foreground",
            )}
          >
            {label}
          </AppText>
        </View>
        {secondary ? (
          <AppText textRole="footnote" numberOfLines={lineCount} className={secondaryClass}>
            {secondary}
          </AppText>
        ) : null}
        {meta}
        {detail && stackDetail ? (
          <AppText textRole="footnote" className="text-foreground-muted">
            {detail}
          </AppText>
        ) : null}
      </View>
      {detail && !stackDetail ? (
        <AppText
          textRole="footnote"
          className="max-w-[40%] shrink text-right text-foreground-muted"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {detail}
        </AppText>
      ) : null}
      {accessory}
    </View>
  );
}

export function SettingsListRow(
  props: SettingsRowLayoutProps & {
    readonly onPress: () => void;
    readonly tone?: "default" | "danger";
    readonly selected?: boolean;
  },
) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.problem ?? props.description, props.detail]
        .filter(Boolean)
        .join(", ")}
      accessibilityState={{
        disabled: Boolean(props.disabled),
        ...(props.selected === undefined ? {} : { checked: props.selected }),
      }}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className="bg-grouped-card"
    >
      <SettingsRowLayout
        {...props}
        accessory={
          <View className="flex-row items-center gap-3">
            {props.selected === undefined ? null : (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                className="size-6 items-center justify-center"
              >
                {Platform.OS === "android" ? (
                  <RadioIndicator selected={props.selected} />
                ) : props.selected ? (
                  <SymbolView
                    name="checkmark"
                    size={18}
                    tintColorClassName="accent-primary-text"
                    type="monochrome"
                    weight="semibold"
                  />
                ) : null}
              </View>
            )}
            <SymbolView
              name="chevron.right"
              size={16}
              tintColorClassName="accent-chevron"
              type="monochrome"
              weight="semibold"
            />
          </View>
        }
      />
    </RowPressable>
  );
}

export function SettingsActionRow(
  props: SettingsRowLayoutProps & {
    readonly icon?: AppSymbolName;
    readonly tone?: "default" | "danger";
    readonly loading?: boolean;
    readonly onPress: () => void;
  },
) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const disabled = Boolean(props.disabled || props.loading);
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.problem ?? props.description]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={props.description}
      accessibilityState={{ disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className="bg-grouped-card"
    >
      <SettingsRowLayout
        {...props}
        disabled={disabled}
        accessory={
          props.loading ? (
            <AppActivityIndicator
              colorClassName={props.tone === "danger" ? "accent-danger-foreground" : "accent-icon"}
            />
          ) : undefined
        }
      />
    </RowPressable>
  );
}

export function SettingsChoiceRow(props: {
  readonly label: string;
  readonly leading?: ReactNode;
  readonly description?: string;
  readonly meta?: ReactNode;
  readonly selected: boolean;
  readonly multiple?: boolean;
  readonly dimmed?: boolean;
  readonly separated?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const indicator = props.multiple ? (
    <SymbolView
      name={props.selected ? "checkmark.circle.fill" : "circle"}
      size={22}
      tintColorClassName={props.selected ? "accent-primary-text" : "accent-icon-subtle"}
      type="monochrome"
    />
  ) : Platform.OS === "android" ? (
    <RadioIndicator selected={props.selected} />
  ) : props.selected ? (
    <SymbolView
      name="checkmark"
      size={18}
      tintColorClassName="accent-primary-text"
      type="monochrome"
      weight="semibold"
    />
  ) : null;

  return (
    <RowPressable
      accessibilityRole={props.multiple ? "checkbox" : "radio"}
      accessibilityLabel={props.label}
      accessibilityHint={props.description}
      accessibilityState={{ checked: props.selected, disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className={cn("bg-grouped-card", props.separated && "border-t border-border-subtle")}
    >
      <SettingsRowLayout
        label={props.label}
        leading={props.leading}
        description={props.description}
        meta={props.meta}
        disabled={props.disabled || props.dimmed}
        accessory={
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-6 items-center justify-center"
          >
            {indicator}
          </View>
        }
      />
    </RowPressable>
  );
}

type SettingsInputRowProps = {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly saving?: boolean;
  readonly autoFocus?: boolean;
  readonly keyboard?: "verbatim" | "url";
  readonly secret?: boolean;
  readonly stored?: boolean;
  readonly multiline?: boolean;
  readonly returnKeyType?: "next" | "done";
  readonly remove?: { readonly label: string; readonly onPress: () => void };
  readonly onSubmit?: (value: string) => void;
  readonly onEndEditing?: (value: string) => void;
} & (
  | { readonly label: string; readonly accessibilityLabel?: string }
  | { readonly label?: undefined; readonly accessibilityLabel: string }
);

export function SettingsInputRow(props: SettingsInputRowProps) {
  const gt = useGT();
  const { fontScale } = useWindowDimensions();
  const input = useRef<{ readonly focus: () => void } | null>(null);
  const { label, disabled = false, multiline = false, saving = false } = props;
  const accessibilityLabel = props.accessibilityLabel ?? props.label ?? "";
  const placeholder = props.stored ? gt`Saved. Type to replace it.` : (props.placeholder ?? "");
  const verbatim = props.keyboard !== undefined;
  const stacked = fontScale >= 1.5;
  const change = (next: string) => {
    if (disabled) return;
    props.onChangeText(
      verbatim && props.secret !== true ? plainTypedText(props.value, next) : next,
    );
  };
  return (
    <Pressable
      accessible={false}
      disabled={disabled}
      onPress={() => input.current?.focus()}
      className={cn(
        "min-h-14 px-4 py-3",
        label !== undefined && !stacked ? "flex-row items-center gap-3" : "justify-center gap-1",
      )}
    >
      {label === undefined ? null : (
        <AppText
          textRole="body"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className={cn("text-foreground", !stacked && "w-28")}
        >
          {label}
        </AppText>
      )}
      <View
        className={cn("flex-row items-center gap-2", !stacked && label !== undefined && "flex-1")}
      >
        {props.secret === undefined ? (
          <AppTextInput
            ref={(view) => {
              input.current = view;
            }}
            accessibilityLabel={accessibilityLabel}
            accessibilityState={{ disabled }}
            value={props.value}
            onChangeText={change}
            placeholder={placeholder}
            editable={!disabled}
            autoFocus={props.autoFocus}
            multiline={multiline}
            scrollEnabled={!multiline}
            returnKeyType={props.returnKeyType}
            onSubmitEditing={(event) => props.onSubmit?.(event.nativeEvent.text)}
            onEndEditing={(event) => props.onEndEditing?.(event.nativeEvent.text)}
            className={cn(
              PLAIN_INPUT_CLASS_NAME,
              "flex-1",
              multiline && "min-h-24",
              disabled && "text-foreground-muted",
            )}
            style={multiline ? undefined : PLAIN_INPUT_LINE_STYLE}
            textAlignVertical={multiline ? "top" : "center"}
            {...(verbatim
              ? {
                  autoCapitalize: "none",
                  autoComplete: "off",
                  autoCorrect: false,
                  importantForAutofill: "no",
                  spellCheck: false,
                  textContentType: "none",
                  keyboardType: props.keyboard === "url" ? "url" : "default",
                }
              : {})}
          />
        ) : (
          <SecretTextInput
            plain
            onMount={(handle) => {
              input.current = handle;
            }}
            accessibilityLabel={accessibilityLabel}
            placeholder={placeholder}
            secret={props.secret}
            value={props.value}
            onChangeText={change}
            editable={!disabled}
            {...(props.returnKeyType === undefined ? {} : { returnKeyType: props.returnKeyType })}
            onSubmitEditing={(value) => props.onSubmit?.(value)}
          />
        )}
        {saving ? (
          <AppActivityIndicator colorClassName="accent-icon" />
        ) : props.remove ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.remove.label}
            disabled={disabled}
            hitSlop={8}
            onPress={props.remove.onPress}
            className={cn(
              "size-7 items-center justify-center active:opacity-60",
              disabled && "opacity-45",
            )}
          >
            <SymbolView
              name="xmark.circle.fill"
              size={20}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
    </Pressable>
  );
}
