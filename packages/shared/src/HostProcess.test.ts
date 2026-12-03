import { expect, it, vi } from "vite-plus/test";
import { LinuxLibc, Platform } from "./HostProcess.ts";

it.each(["win32", "darwin"] as const)("skips the Node diagnostic report on %s", (host) => {
  using _platform = vi.spyOn(Platform, "defaultValue").mockReturnValue(host);
  using report = vi.spyOn(process.report, "getReport").mockReturnValue({});
  expect(LinuxLibc.defaultValue()).toBeUndefined();
  expect(report).not.toHaveBeenCalled();
});

it("distinguishes glibc on Linux and retains the musl fallback", () => {
  using _platform = vi.spyOn(Platform, "defaultValue").mockReturnValue("linux");
  using report = vi
    .spyOn(process.report, "getReport")
    .mockReturnValue({ header: { glibcVersionRuntime: "2.36" } });
  expect(LinuxLibc.defaultValue()).toBe("gnu");
  report.mockReturnValue({ header: {} });
  expect(LinuxLibc.defaultValue()).toBe("musl");
  report.mockImplementation(() => {
    throw new Error("unavailable");
  });
  expect(LinuxLibc.defaultValue()).toBe("musl");
});
