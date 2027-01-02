import { msg, plural, part as gtPart } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export function zipDownloadTimeLeft(
  input: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
    readonly elapsedMs: number;
  },
  resolve: MessageResolver = m,
) {
  if (input.receivedBytes <= 0 || input.totalBytes <= input.receivedBytes || input.elapsedMs < 1000)
    return null;
  const seconds = Math.ceil(
    ((input.totalBytes - input.receivedBytes) * input.elapsedMs) / input.receivedBytes / 1000,
  );
  if (seconds < 60) {
    return resolve(
      msg`${plural(
        { seconds },
        {
          one: gtPart`About ${{ seconds }} second left`,
          other: gtPart`About ${{ seconds }} seconds left`,
        },
      )}`,
    );
  }
  const minutes = Math.ceil(seconds / 60);
  return resolve(
    msg`${plural(
      { minutes },
      {
        one: gtPart`About ${{ minutes }} minute left`,
        other: gtPart`About ${{ minutes }} minutes left`,
      },
    )}`,
  );
}
