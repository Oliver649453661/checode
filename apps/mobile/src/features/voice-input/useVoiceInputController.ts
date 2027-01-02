import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@cheche/client-runtime/voice-input";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import * as Dialog from "../../components/ui/Dialog";
import { openSettings } from "../settings/settings-navigation";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { createVoiceInputTarget } from "./voiceInputSession";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly label: string;
  readonly readDraftMessage: () => string | null;
  readonly selection: ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const global = useGlobalVoiceInput();
  const { session } = global;
  const mounted = useRef(true);
  const latestSelection = useRef({
    ownerKey: input.ownerKey,
    onChangeSelection: input.onChangeSelection,
  });
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- keeps the latest selection setter available to async transcription callbacks
  useLayoutEffect(() => {
    latestSelection.current = {
      ownerKey: input.ownerKey,
      onChangeSelection: input.onChangeSelection,
    };
  }, [input.ownerKey, input.onChangeSelection]);
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- tracks mount so async transcription results skip a composer that has unmounted
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      const ownerKey = input.ownerKey;
      if (!ownerKey || input.hidden) return;
      session.setOwnerFocused(ownerKey, true);
      return () => session.setOwnerFocused(ownerKey, false);
    }, [input.hidden, input.ownerKey, session]),
  );

  const start = () => {
    if (!input.ownerKey || input.disabled) return;
    if (global.needsServerVoiceSetup) {
      Dialog.alert(
        gt`Voice`,
        gt`On-device transcription is not available on this device. Choose a connected environment above to transcribe with a local server model or a cloud provider.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          {
            text: gt`Open Settings`,
            onPress: () => openSettings(navigation, "SettingsVoice"),
          },
        ],
      );
      return;
    }
    const ownerKey = input.ownerKey;
    const onChangeDraftMessage = input.onChangeDraftMessage;
    void session.start({
      ...createVoiceInputTarget(
        ownerKey,
        input.readDraftMessage,
        (text, selection) => {
          onChangeDraftMessage(text);
          if (mounted.current && latestSelection.current.ownerKey === ownerKey) {
            latestSelection.current.onChangeSelection(selection);
          }
        },
        input.selection,
      ),
      label: input.label,
    });
  };

  const state = global.ownerKey === input.ownerKey ? global.state : IDLE_STATE;
  const isBusy = voiceInputBlocksSubmission(state);
  return {
    isAvailable: global.isAvailable && (!global.isBusy || global.ownerKey === input.ownerKey),
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    isBusy,
    freezesEditor: isBusy,
    blocksSubmission: isBusy,
    start,
    stop: global.stop,
    cancel: global.cancel,
  };
}
