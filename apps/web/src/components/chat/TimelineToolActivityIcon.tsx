import { type ToolActivityIcon } from "@cheche/contracts";
import { toolActivityFaviconUrl } from "@cheche/shared/favicon";
import { getProjectFaviconCacheKey } from "@cheche/shared/projectFavicon";
import { use, useState } from "react";
import { useAssetUrlState } from "../../assets/assetUrls";
import { cn } from "~/lib/utils";
import { WorkActivityIcon, type WorkEntryIconName } from "./ActivityIcons";
import { TimelineRowCtx } from "./timelineRowContext";

export type { WorkEntryIconName };

export const failedToolIconClassName = "text-primary/45";

export function toolIconAcceptsTint(toolIcon: ToolActivityIcon | undefined): boolean {
  return toolIcon === undefined;
}

export function ToolActivityIconView(props: {
  icon: ToolActivityIcon | undefined;
  fallbackName: WorkEntryIconName;
  className: string;
  muted: boolean;
  animated?: boolean;
  observeVisibility?: boolean;
}) {
  const fallbackClassName = cn(props.className, props.muted && "opacity-60");
  const animated = props.animated === true;
  const observeVisibility = props.observeVisibility ?? true;
  if (!props.icon) {
    return (
      <WorkActivityIcon
        name={props.fallbackName}
        className={fallbackClassName}
        animated={animated}
        observeVisibility={observeVisibility}
      />
    );
  }
  if (props.icon._tag === "website") {
    const { resolvedTheme } = use(TimelineRowCtx);
    const src = toolActivityFaviconUrl(props.icon, resolvedTheme, 32);
    return src ? (
      <ToolActivityImageIcon
        key={src}
        cacheKey={src}
        src={src}
        fallbackName={props.fallbackName}
        className={props.className}
        muted={props.muted}
        animated={animated}
        observeVisibility={observeVisibility}
      />
    ) : (
      <WorkActivityIcon
        name={props.fallbackName}
        className={fallbackClassName}
        animated={animated}
        observeVisibility={observeVisibility}
      />
    );
  }
  if (props.icon._tag === "themed-logo") {
    const { resolvedTheme } = use(TimelineRowCtx);
    const src =
      resolvedTheme === "dark"
        ? (props.icon.logoUrlDark ?? props.icon.logoUrl)
        : props.icon.logoUrl;
    return (
      <ToolActivityImageIcon
        key={src}
        cacheKey={src}
        src={src}
        fallbackName={props.fallbackName}
        className={props.className}
        muted={props.muted}
        animated={animated}
        observeVisibility={observeVisibility}
      />
    );
  }
  return (
    <NativeAppToolActivityIcon
      app={props.icon.app}
      fallbackName={props.fallbackName}
      className={cn(props.className, "size-5")}
      muted={props.muted}
      animated={animated}
      observeVisibility={observeVisibility}
    />
  );
}

function NativeAppToolActivityIcon(props: {
  app: Extract<ToolActivityIcon, { readonly _tag: "native-app" }>["app"];
  fallbackName: WorkEntryIconName;
  className: string;
  muted: boolean;
  animated: boolean;
  observeVisibility: boolean;
}) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const asset = useAssetUrlState(activeThreadEnvironmentId, {
    _tag: "native-app-icon",
    app: props.app,
  });
  if (asset._tag !== "Success") {
    return (
      <WorkActivityIcon
        name={props.fallbackName}
        className={cn(props.className, props.muted && "opacity-60")}
        animated={props.animated}
        observeVisibility={props.observeVisibility}
      />
    );
  }
  const cacheKey = getProjectFaviconCacheKey(
    activeThreadEnvironmentId,
    JSON.stringify(props.app),
    asset.url,
  );
  return (
    <ToolActivityImageIcon
      key={cacheKey}
      cacheKey={cacheKey}
      src={asset.url}
      fallbackName={props.fallbackName}
      className={props.className}
      muted={props.muted}
      animated={props.animated}
      observeVisibility={props.observeVisibility}
    />
  );
}

const loadedToolActivityIconSrcs = new Map<string, string>();

function ToolActivityImageIcon(props: {
  cacheKey: string;
  src: string;
  fallbackName: WorkEntryIconName;
  className: string;
  muted: boolean;
  animated: boolean;
  observeVisibility: boolean;
}) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(
    () => loadedToolActivityIconSrcs.get(props.cacheKey) ?? null,
  );
  const isLoading = displayedSrc !== props.src;
  const handleLoadError = (failedSrc: string) => {
    if (loadedToolActivityIconSrcs.get(props.cacheKey) === failedSrc) {
      loadedToolActivityIconSrcs.delete(props.cacheKey);
    }
    setDisplayedSrc((currentSrc) => (currentSrc === failedSrc ? null : currentSrc));
  };
  return (
    <>
      {displayedSrc === null ? (
        <WorkActivityIcon
          name={props.fallbackName}
          className={cn(props.className, props.muted && "opacity-60")}
          animated={props.animated}
          observeVisibility={props.observeVisibility}
        />
      ) : null}
      {displayedSrc ? (
        <span
          className={cn(
            props.className,
            "inline-block overflow-hidden rounded-xs bg-background",
            props.muted && "dark:opacity-70",
          )}
        >
          <img
            src={displayedSrc}
            alt=""
            aria-hidden
            decoding="async"
            referrerPolicy="no-referrer"
            className={cn("block size-full object-contain", props.muted && "light:brightness-70")}
            onError={() => handleLoadError(displayedSrc)}
          />
        </span>
      ) : null}
      {isLoading ? (
        <img
          src={props.src}
          alt=""
          aria-hidden
          decoding="async"
          referrerPolicy="no-referrer"
          className="hidden"
          onLoad={() => {
            loadedToolActivityIconSrcs.set(props.cacheKey, props.src);
            setDisplayedSrc(props.src);
          }}
          onError={() => handleLoadError(props.src)}
        />
      ) : null}
    </>
  );
}
