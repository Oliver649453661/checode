import { createContext, use } from "react";

/**
 * Where top-level popups mount. Unset means Base UI's enclosing portal node or `document.body`.
 * A thread pop-out provides its own window's container, and portals that establish a Base UI
 * portal node clear it so nested popups inherit that node instead of mounting as siblings.
 */
export const PortalContainerContext = createContext<HTMLElement | undefined>(undefined);

export const usePortalContainer = () => use(PortalContainerContext);
