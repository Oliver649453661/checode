import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { AppBar } from "../../../components/ui/AppBar";
import type { AppBarConfirm } from "../../../components/ui/AppBar.types";
import { BottomSheetContext } from "../../../components/ui/BottomSheetContext";
import { RoutedFormSheetContext } from "../../../components/ui/RoutedFormSheetContext";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import type { SettingsSheetConfirm, SettingsSheetProps } from "./SettingsSheet";

export type { SettingsSheetConfirm, SettingsSheetPage, SettingsSheetProps } from "./SettingsSheet";

function toAppBarConfirm(confirm: SettingsSheetConfirm | undefined): AppBarConfirm | undefined {
  if (confirm === undefined) return undefined;
  const { forward: _forward, ...rest } = confirm;
  return rest;
}

export function SettingsSheet(props: SettingsSheetProps) {
  const containerStyle = useResolveClassNames("bg-header");
  const gt = useGT();
  const [kept, setKept] = useState(true);
  const isOpen = kept && props.open !== false;
  const { pages = [] } = props;
  const page = pages.at(-1);
  const rootConfirm = toAppBarConfirm(props.confirm);
  const pageConfirm = toAppBarConfirm(page?.confirm);
  const close = props.dismissDisabled
    ? undefined
    : (props.onCloseRequest ?? (() => setKept(false)));
  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.fullHeight ? [0.9] : [0.5, 0.9]}
      prefersGrabberVisible={false}
      preventNativeDismiss={
        props.dismissDisabled || page !== undefined || props.onCloseRequest !== undefined
      }
      onNativeDismissPrevented={
        page ? page.onBack : props.dismissDisabled ? undefined : props.onCloseRequest
      }
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          <View collapsable={false} className="absolute inset-0 bg-header">
            {page ? (
              <AppBar
                sheet
                title={page.title}
                onBack={page.onBack}
                hideBottomBorder
                {...(pageConfirm ? { confirm: pageConfirm } : {})}
              />
            ) : (
              <AppBar
                sheet
                title={props.title}
                hideBottomBorder
                {...(rootConfirm
                  ? { confirm: rootConfirm, onClose: close, closeAccessibilityLabel: gt`Cancel` }
                  : { onBack: close })}
              />
            )}
            <ScreenContent>
              <View collapsable={false} className={page ? "hidden" : "flex-1"}>
                {props.children}
              </View>
              {pages.map((entry) => (
                <View
                  key={entry.key}
                  collapsable={false}
                  className={entry === page ? "flex-1" : "hidden"}
                >
                  {entry.children}
                </View>
              ))}
            </ScreenContent>
            <View
              pointerEvents="none"
              className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
            />
          </View>
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}
