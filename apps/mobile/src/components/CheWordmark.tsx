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
        d="M 16.2 5.16 A 1.68 1.68 0 0 1 16.2 8.52 H 12.48 A 3.48 3.48 0 0 0 9 12 A 3.48 3.48 0 0 0 12.48 15.48 H 16.2 A 1.68 1.68 0 0 1 16.2 18.84 H 12.48 A 6.84 6.84 0 0 1 5.64 12 A 6.84 6.84 0 0 1 12.48 5.16 Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}

export { CheWordmark as CheCodeWordmark };
