import { T, useGT } from "gt-react";
import * as React from "react";

import { cn } from "~/lib/utils";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";

const SIDEBAR_WIDTH_MOBILE = "calc(100vw - var(--spacing) * 3)";

export function SidebarMobileSheet({
  side,
  openMobile,
  setOpenMobile,
  setMobileSheetMounted,
  panelAnimationsActive,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  side: "left" | "right";
  openMobile: boolean;
  setOpenMobile: (open: boolean) => void;
  setMobileSheetMounted: (mounted: boolean) => void;
  panelAnimationsActive: boolean;
}) {
  const gt = useGT();
  return (
    <Sheet
      onOpenChange={setOpenMobile}
      onOpenChangeComplete={(open) => {
        if (!open) setMobileSheetMounted(false);
      }}
      open={openMobile}
    >
      {/* Children stay mounted while closed so their window shortcuts, like thread jumps, keep working. */}
      <SheetPopup
        keepMounted
        {...(panelAnimationsActive ? {} : { transitionDurationMs: 0 })}
        className={cn(
          "w-(--sidebar-width) max-w-none bg-sidebar surface-grain p-0 text-sidebar-foreground",
          className,
        )}
        data-mobile="true"
        data-sidebar="sidebar"
        data-slot="sidebar"
        showCloseButton={false}
        side={side}
        style={
          {
            "--sidebar-width": SIDEBAR_WIDTH_MOBILE,
          } as React.CSSProperties
        }
      >
        <SheetHeader className="sr-only">
          <SheetTitle>{props["aria-label"] ?? gt`Sidebar`}</SheetTitle>
          <SheetDescription>
            <T>Displays the mobile sidebar.</T>
          </SheetDescription>
        </SheetHeader>
        <div
          className={cn(
            "flex h-full w-full flex-col pb-safe pt-safe",
            side === "left" ? "pl-safe" : "pr-safe",
          )}
          {...props}
        >
          {children}
        </div>
      </SheetPopup>
    </Sheet>
  );
}
