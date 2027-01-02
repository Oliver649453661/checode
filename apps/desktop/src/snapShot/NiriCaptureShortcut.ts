// @effect-diagnostics globalTimers:off -- Bound session-bus registration at a native callback boundary.
import type { Message, MessageBus } from "dbus-next";

import {
  NIRI_CAPTURE_INTERFACE as INTERFACE,
  NIRI_CAPTURE_PATH as PATH,
} from "./linuxCaptureSession.ts";

export async function startNiriCaptureShortcut(
  appId: string,
  onCapture: () => void,
  onFailure: () => void,
  providedBus?: MessageBus,
): Promise<() => void> {
  const { Message, MessageType, NameFlag, RequestNameReply, sessionBus } =
    await import("dbus-next");
  const bus = providedBus ?? sessionBus();
  let closed = false;
  let started = false;
  const close = () => {
    if (closed) return;
    closed = true;
    bus.disconnect();
  };
  const failure = new Promise<never>((_, reject) => {
    bus.on("error", (error: Error) => {
      reject(error);
      if (started && !closed) onFailure();
      close();
    });
  });
  void failure.catch(() => undefined);
  bus.addMethodHandler((message: Message) => {
    if (message.path !== PATH || message.interface !== INTERFACE || message.member !== "Capture")
      return false;
    if (message.signature || message.body.length) {
      // Preserve dbus-next's numeric reply serial; its newError factory has incorrect types.
      const reply = Message.newMethodReturn(message, "s", ["Capture takes no arguments."]);
      reply.type = MessageType.ERROR;
      reply.errorName = "org.freedesktop.DBus.Error.InvalidArgs";
      bus.send(reply);
      return true;
    }
    if (!closed) onCapture();
    bus.send(Message.newMethodReturn(message));
    return true;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      bus.requestName(`${appId}.SnapShot`, NameFlag.DO_NOT_QUEUE),
      failure,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Niri capture shortcut registration timed out.")),
          5_000,
        );
      }),
    ]);
    if (result !== RequestNameReply.PRIMARY_OWNER)
      throw new Error("Another CheCode instance already owns the capture shortcut.");
    started = true;
    return close;
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
