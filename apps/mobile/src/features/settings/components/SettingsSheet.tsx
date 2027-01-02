import { useGT } from "gt-react-native";
import { useId, useState, type ReactNode } from "react";
import { Platform, View } from "react-native";
import { FormSheet, ScreenStack, ScreenStackHeaderRightView } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import type { AppBarConfirm } from "../../../components/ui/AppBar.types";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { nativeHeaderScrollEdgeEffects } from "../../../native/StackHeader";
import { formSheetDetents } from "../../../native/sheet-surface";
import { NativeHeader, NativeScreen } from "../../../native/ThemedScreenStack";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

const HEADER_PROPS = {
  backgroundColor: "rgba(0,0,0,0)",
  tintColorClassName: "accent-foreground",
  hideShadow: false,
  titleColorClassName: "accent-foreground",
  titleFontSize: 18,
  titleFontWeight: "800",
  translucent: true,
} as const;

export interface SettingsSheetConfirm extends AppBarConfirm {
  readonly forward?: boolean;
}

export interface SettingsSheetPage {
  readonly key: string;
  readonly title: string;
  readonly children: ReactNode;
  readonly onBack: () => void;
  readonly confirm?: SettingsSheetConfirm;
}

export interface SettingsSheetProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly open?: boolean;
  readonly onCloseRequest?: (() => void) | undefined;
  readonly dismissDisabled?: boolean;
  readonly confirm?: SettingsSheetConfirm;
  readonly fullHeight?: boolean;
  readonly pages?: ReadonlyArray<SettingsSheetPage>;
}

/** Controlled multi-page FormSheet for settings flows (provider wizard, custom models, etc.). */
export function SettingsSheet(props: SettingsSheetProps) {
  const gt = useGT();
  const containerStyle = useResolveClassNames("bg-sheet");
  const { colors } = useControlTheme();
  const screenId = useId();
  const [kept, setKept] = useState(true);
  const isOpen = kept && props.open !== false;
  const close = () => {
    if (props.dismissDisabled) return;
    if (props.onCloseRequest) props.onCloseRequest();
    else setKept(false);
  };

  const { confirm, pages = [] } = props;
  const confirmItems = (action: SettingsSheetConfirm, id: string) =>
    action.loading
      ? undefined
      : [
          {
            type: "button" as const,
            icon: {
              name: action.forward ? ("arrow.right" as const) : ("checkmark" as const),
              type: "sfSymbol" as const,
            },
            variant: "prominent" as const,
            tintColor: colors["--color-prominent-action"],
            accessibilityLabel: action.label,
            identifier: `settings-sheet-confirm-${id}`,
            disabled: action.disabled,
            onPress: action.onPress,
          },
        ];
  const closeItem = {
    type: "button" as const,
    icon: { name: "xmark" as const, type: "sfSymbol" as const },
    accessibilityLabel: confirm ? gt`Cancel` : gt`Close ${{ title: props.title }}`,
    identifier: `settings-sheet-close-${screenId}`,
    disabled: props.dismissDisabled,
    onPress: close,
  };

  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.fullHeight ? [1] : formSheetDetents(0.5, 0.9)}
      prefersGrabberVisible
      preventNativeDismiss={props.dismissDisabled || props.onCloseRequest !== undefined}
      onNativeDismissPrevented={props.dismissDisabled ? undefined : props.onCloseRequest}
      prefersHorizontalBars
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <View collapsable={false} className="absolute inset-0 bg-sheet">
        <ScreenStack style={{ flex: 1 }}>
          <NativeScreen
            activityState={2}
            enabled
            isNativeStack
            screenId={`settings-sheet-${screenId}`}
            scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
            className="flex-1 bg-sheet"
          >
            {props.children}
            <NativeHeader
              {...HEADER_PROPS}
              hideBackButton
              title={props.title}
              headerLeftBarButtonItems={confirm ? [closeItem] : undefined}
              headerRightBarButtonItems={confirm ? confirmItems(confirm, screenId) : [closeItem]}
            >
              <ConfirmProgress confirm={confirm} />
            </NativeHeader>
          </NativeScreen>
          {pages.map((page) => (
            <NativeScreen
              key={page.key}
              activityState={2}
              enabled
              isNativeStack
              screenId={`settings-sheet-page-${screenId}-${page.key}`}
              scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
              className="absolute inset-0 bg-sheet"
              onDismissed={page.onBack}
            >
              {page.children}
              <NativeHeader
                {...HEADER_PROPS}
                title={page.title}
                backButtonDisplayMode="minimal"
                headerRightBarButtonItems={
                  page.confirm ? confirmItems(page.confirm, `${screenId}-${page.key}`) : undefined
                }
              >
                <ConfirmProgress confirm={page.confirm} />
              </NativeHeader>
            </NativeScreen>
          ))}
        </ScreenStack>
      </View>
    </FormSheet>
  );
}

function ConfirmProgress({ confirm }: { readonly confirm: SettingsSheetConfirm | undefined }) {
  if (!confirm?.loading) return null;
  return (
    <ScreenStackHeaderRightView>
      <View
        className="size-11 items-center justify-center"
        accessible
        accessibilityLabel={confirm.label}
        accessibilityState={{ busy: true }}
      >
        <AppActivityIndicator colorClassName="accent-prominent-action" />
      </View>
    </ScreenStackHeaderRightView>
  );
}
