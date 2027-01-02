import { lazyPanel } from "../../lib/lazyPanel";

export const ThreadTerminalDrawer = lazyPanel(() => import("../ThreadTerminalDrawer"));
export const preloadThreadTerminalDrawer = ThreadTerminalDrawer.preload;
