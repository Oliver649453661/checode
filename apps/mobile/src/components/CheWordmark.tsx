import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function CheWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="CheCode"
      height={props.height}
      width={props.height}
      viewBox="0 0 24 24"
    >
      <ThemedPath
        d="M14 5.25H8.75C6.40279 5.25 4.5 7.15279 4.5 9.5V14.5C4.5 16.8472 6.40279 18.75 8.75 18.75H14"
        color={props.color}
        colorClassName={props.colorClassName}
        stroke="currentColor"
        strokeWidth={2.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <ThemedPath
        d="M16.75 7.6C17.05 10.45 18.15 11.7 21.15 12C18.15 12.3 17.05 13.55 16.75 16.4C16.45 13.55 15.35 12.3 12.35 12C15.35 11.7 16.45 10.45 16.75 7.6Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}

export { CheWordmark as CheCodeWordmark };
