import { lazyPanel } from "../../lib/lazyPanel";

export const LazyFilePreviewPanel = lazyPanel(() => import("./FilePreviewPanel"));
