import type { EnvironmentId, PullRequestArtifactsInput, ScopedThreadRef } from "@cheche/contracts";
import { pullRequestArtifactDocument } from "@cheche/shared/pullRequestArtifact";
import type {
  PullRequestArtifactPage,
  PullRequestArtifactSelection,
} from "@cheche/client-runtime/state/pull-requests";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  CodeXmlIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileTextIcon,
  PackageOpenIcon,
} from "lucide-react";
import { useContext, useImperativeHandle, useState, type Ref } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { Button } from "~/components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";

function HtmlArtifact({
  name,
  environmentId,
  input,
}: {
  name: string;
  environmentId: EnvironmentId;
  input: PullRequestArtifactsInput;
}) {
  const gt = useGT();
  const { data, error, refresh, isPending } = useEnvironmentQuery(
    pullRequestEnvironment.artifacts({ environmentId, input }),
    useMessages(),
  );
  const [approved, setApproved] = useState<string | null>(null);
  const html = data?.html;
  if (error || html === undefined) {
    return (
      <div className="p-3 text-sm text-muted-foreground">
        {error ?? (data ? gt`Preview unavailable` : <Spinner tone="muted" size="sm" />)}
        {error ? (
          <Button size="xs" variant="ghost" disabled={isPending} onClick={refresh}>
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
    );
  }
  const preview = approved === html;
  return (
    <div className="mx-2 overflow-hidden rounded-lg border">
      <div className="flex items-center justify-between border-b p-1.5">
        <ToggleGroup
          aria-label={name}
          value={[preview ? "preview" : "source"]}
          onValueChange={([mode]) => {
            if (mode) setApproved(mode === "preview" ? html : null);
          }}
        >
          <Toggle value="source">
            <CodeXmlIcon />
            <T>Source</T>
          </Toggle>
          <Toggle value="preview">
            <EyeIcon />
            <T>Preview</T>
          </Toggle>
        </ToggleGroup>
        <span className="px-2 font-mono text-xs text-muted-foreground">
          <T>HTML</T>
        </span>
      </div>
      {preview ? (
        <iframe
          title={name}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={pullRequestArtifactDocument(html, true)}
          className="block h-[60dvh] w-full border-0 bg-white"
        />
      ) : (
        <pre className="max-h-80 overflow-auto bg-muted/30 p-3 font-mono text-xs leading-relaxed">
          {html}
        </pre>
      )}
    </div>
  );
}

export default function PullRequestArtifactsTab({
  active,
  refreshRef,
  artifactPage,
  onSelect,
  cwd,
  host,
}: {
  active: boolean;
  refreshRef: Ref<() => void>;
  artifactPage: PullRequestArtifactPage;
  onSelect: (selection: PullRequestArtifactSelection) => void;
  cwd: string;
  host: { url: string; openLabel: string; threadRef: ScopedThreadRef | null };
}) {
  const gt = useGT();
  const openLink = useOpenLink(host.threadRef);
  const markdown = useContext(PullRequestMarkdownContext);
  const { revision, expanded, target } = artifactPage;
  const { environmentId, input } = target;
  const { page } = input;
  const setPage = (next: number) => onSelect({ revision, page: next, expanded: null });
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    active ? pullRequestEnvironment.artifacts(target) : null,
    useMessages(),
  );
  useImperativeHandle(active ? refreshRef : null, () => refresh, [refresh]);
  if (!active) return null;
  if (!data && !error) {
    return (
      <div className="m-auto">
        <Spinner tone="muted" size="md" />
      </div>
    );
  }
  if (!error && data?.items.length === 0 && page === 1) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <PackageOpenIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>No artifacts for this revision</T>
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <div
      key={page}
      tabIndex={-1}
      data-workspace-focus-default
      className="min-h-0 overflow-y-auto px-4 pb-20 outline-none"
    >
      {error ? (
        <PullRequestsUnavailableState
          title={gt`Could not load artifacts`}
          error={error}
          host={host}
          refreshing={isPending}
          onRetry={refresh}
        />
      ) : null}
      {data?.items.map((item) => {
        const url = `${host.url}/${item.number}`;
        const expandable = item.markdown !== null || item.htmlUpdatedAt !== undefined;
        const open = expandable && expanded === item.number;
        const Icon = item.htmlUpdatedAt ? CodeXmlIcon : FileTextIcon;
        const label = (
          <>
            <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium wrap-anywhere">{item.name}</span>
              <span className="flex items-center gap-2 text-xs text-muted-foreground">
                {item.author ? <span className="truncate">@{item.author}</span> : null}
                {item.commitSha ? <code>{item.commitSha.slice(0, 7)}</code> : null}
              </span>
            </span>
          </>
        );
        const row =
          "group flex w-full items-center gap-3 rounded-md px-2 py-2.5 text-left hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
        return (
          <section key={item.number} className="border-b border-border/60 py-1">
            {expandable ? (
              <button
                type="button"
                className={row}
                aria-expanded={open}
                onClick={() => onSelect({ revision, page, expanded: open ? null : item.number })}
              >
                {label}
                <ChevronRightIcon
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground group-aria-expanded:rotate-90"
                />
              </button>
            ) : null}
            {open && item.markdown !== null ? (
              <PullRequestMarkdownContext
                value={
                  markdown && {
                    ...markdown,
                    extensions: { ...markdown.extensions, artifactUrl: url },
                  }
                }
              >
                <PullRequestMarkdown
                  text={item.markdown}
                  cwd={cwd}
                  environmentId={environmentId}
                  className="p-2"
                />
              </PullRequestMarkdownContext>
            ) : null}
            {open && item.htmlUpdatedAt !== undefined ? (
              <HtmlArtifact
                key={item.htmlUpdatedAt}
                name={item.name}
                environmentId={environmentId}
                input={{ ...input, html: { number: item.number, updatedAt: item.htmlUpdatedAt } }}
              />
            ) : null}
            {open || !expandable ? (
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className={
                  !expandable
                    ? row
                    : "inline-flex items-center gap-1 p-2 text-xs text-muted-foreground hover:text-foreground"
                }
                onClick={(event) => {
                  event.preventDefault();
                  void openLink(url, { event }).catch(console.error);
                }}
              >
                {expandable ? host.openLabel : label}
                <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </a>
            ) : null}
          </section>
        );
      })}
      {page > 1 || data?.hasNextPage ? (
        <div className="flex justify-between py-3">
          <Button
            size="xs"
            variant="outline"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >{gt`Previous`}</Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!data?.hasNextPage}
            onClick={() => setPage(page + 1)}
          >{gt`Next`}</Button>
        </div>
      ) : null}
    </div>
  );
}
