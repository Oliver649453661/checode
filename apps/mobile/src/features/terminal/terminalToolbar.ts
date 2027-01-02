import type { HostPlatform, PendingModifier } from "@cheche/client-runtime/mobile-terminal-input";

export type TerminalToolbarAction =
  | {
      readonly kind: "send";
      readonly key: string;
      readonly label: string;
      readonly data: string;
      readonly accessibilityLabel?: string;
    }
  | {
      readonly kind: "clear";
      readonly key: string;
      readonly label: string;
      readonly accessibilityLabel?: string;
    }
  | {
      readonly kind: "modifier";
      readonly key: string;
      readonly label: string;
      readonly modifier: PendingModifier;
      readonly accessibilityLabel?: string;
    };

export interface TerminalToolbarLabels {
  readonly escape: string;
  readonly interrupt: string;
  readonly enter: string;
  readonly tab: string;
  readonly clear: string;
  readonly arrowUp: string;
  readonly arrowDown: string;
  readonly arrowLeft: string;
  readonly arrowRight: string;
}

export function buildTerminalToolbarActions(
  hostPlatform: HostPlatform,
  labels: TerminalToolbarLabels,
): ReadonlyArray<TerminalToolbarAction> {
  const modifierActions: ReadonlyArray<TerminalToolbarAction> =
    hostPlatform === "mac"
      ? [
          { kind: "modifier", key: "cmd", label: "cmd", modifier: "meta" },
          { kind: "modifier", key: "ctrl", label: "ctrl", modifier: "ctrl" },
        ]
      : [
          { kind: "modifier", key: "ctrl", label: "ctrl", modifier: "ctrl" },
          { kind: "modifier", key: "alt", label: "alt", modifier: "meta" },
        ];

  return [
    {
      kind: "send",
      key: "esc",
      label: "esc",
      data: "\u001b",
      accessibilityLabel: labels.escape,
    },
    {
      kind: "send",
      key: "ctrl-c",
      label: "^C",
      data: "\u0003",
      accessibilityLabel: labels.interrupt,
    },
    {
      kind: "send",
      key: "enter",
      label: "↵",
      data: "\r",
      accessibilityLabel: labels.enter,
    },
    {
      kind: "send",
      key: "tab",
      label: "tab",
      data: "\t",
      accessibilityLabel: labels.tab,
    },
    ...modifierActions,
    {
      kind: "send",
      key: "up",
      label: "↑",
      data: "\u001b[A",
      accessibilityLabel: labels.arrowUp,
    },
    {
      kind: "send",
      key: "down",
      label: "↓",
      data: "\u001b[B",
      accessibilityLabel: labels.arrowDown,
    },
    {
      kind: "send",
      key: "left",
      label: "←",
      data: "\u001b[D",
      accessibilityLabel: labels.arrowLeft,
    },
    {
      kind: "send",
      key: "right",
      label: "→",
      data: "\u001b[C",
      accessibilityLabel: labels.arrowRight,
    },
    { kind: "clear", key: "clear", label: "clear", accessibilityLabel: labels.clear },
    { kind: "send", key: "tilde", label: "~", data: "~" },
    { kind: "send", key: "pipe", label: "|", data: "|" },
    { kind: "send", key: "slash", label: "/", data: "/" },
    { kind: "send", key: "dash", label: "-", data: "-" },
  ];
}
