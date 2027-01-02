import { useEffect, useLayoutEffect, useRef } from "react";
import { Platform } from "react-native";
import type {
  WebViewErrorEvent,
  WebViewNavigationEvent,
  WebViewProgressEvent,
} from "react-native-webview/lib/WebViewTypes";

/**
 * Calls `onCut` when a page's download is cut after the page began to show, which
 * react-native-webview does not report on iOS. Progress then ends without the load end that
 * otherwise follows at once.
 */
export function useCutWebViewLoad(onCut: (url: string) => void) {
  const onCutRef = useRef(onCut);
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- keeps the latest onCut callback available to the pending iOS load-cut timer
  useLayoutEffect(() => {
    onCutRef.current = onCut;
  }, [onCut]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A frame that a finished page adds later ends its progress without a load end too.
  const finished = useRef(false);
  const stop = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- clears the pending timer when the web view goes away
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    handleLoadStart: () => {
      stop();
      finished.current = false;
    },
    handleLoadProgress: (event: WebViewProgressEvent) => {
      const { progress, url } = event.nativeEvent;
      if (Platform.OS !== "ios" || finished.current || progress < 1) return;
      stop();
      timer.current = setTimeout(() => onCutRef.current(url), 1_000);
    },
    /** A page that changes its own address ends a load as well, before its progress has ended. */
    handleLoadEnd: (event?: WebViewNavigationEvent | WebViewErrorEvent) => {
      if (event?.nativeEvent.loading === true) return;
      stop();
      finished.current = true;
    },
    handleLoadError: () => {
      stop();
      finished.current = true;
    },
  };
}
