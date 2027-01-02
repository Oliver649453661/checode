import { expect, it, vi } from "vite-plus/test";
import { requestMicrophone } from "./requestMicrophone";

it("reopens the Linux desktop microphone once after NotFoundError", async () => {
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Disconnected", "NotFoundError"))
    .mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValue(true);
  const navigatorSpy = vi.spyOn(globalThis, "navigator", "get").mockReturnValue({
    mediaDevices: { getUserMedia },
  } as unknown as Navigator);
  vi.stubGlobal("window", {
    desktopBridge: {
      getClientPlatform: () => "linux",
      restartAudioService,
    },
  });
  try {
    expect(await requestMicrophone("")).toBe(stream);
    expect(getUserMedia.mock.calls).toEqual([[{ audio: true }], [{ audio: true }]]);
    expect(restartAudioService).toHaveBeenCalledOnce();
  } finally {
    navigatorSpy.mockRestore();
    vi.unstubAllGlobals();
  }
});
