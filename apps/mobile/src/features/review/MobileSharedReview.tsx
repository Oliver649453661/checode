import { useContext, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import * as Schema from "effect/Schema";
import {
  ReviewCommentContextRecord,
  type EnvironmentId,
  type ThreadId,
  type SharedReviewNote,
} from "@cheche/contracts";
import { sameProjectWorktree } from "@cheche/shared/path";
import { squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { useEnvironmentServerConfig, useThreadShells } from "../../state/entities";
import { reviewEnvironment } from "../../state/review";
import { useAtomCommand } from "../../state/use-atom-command";

const isReviewRecord = Schema.is(ReviewCommentContextRecord);
type Props = { environmentId: EnvironmentId; threadId: ThreadId; draft?: unknown };
function Action({
  label,
  onPress,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      className="px-3 py-2"
    >
      <Text className="text-foreground">{label}</Text>
    </Pressable>
  );
}
export function MobileSharedReview(props: Props) {
  const config = useEnvironmentServerConfig(props.environmentId);
  const [open, setOpen] = useState(false);
  const gt = useGT();
  if (!config?.environment.capabilities.reviewNoteDelivery) return null;
  return (
    <View>
      <Action label={gt("Worktree review notes")} onPress={() => setOpen(!open)} />
      {open && <SharedNotes {...props} />}
    </View>
  );
}
function SharedNotes({ environmentId, threadId, draft }: Props) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const shells = useThreadShells();
  const source = shells.find((t) => t.environmentId === environmentId && t.id === threadId);
  const targets = shells.filter(
    (t) =>
      source &&
      t.environmentId === environmentId &&
      !t.archivedAt &&
      sameProjectWorktree(source, t),
  );
  const [target, setTarget] = useState(threadId);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [editing, setEditing] = useState<SharedReviewNote | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const query = reviewEnvironment.reviewNotes({ environmentId, input: { threadId } });
  const response = useAtomValue(query);
  const notes = response._tag === "Success" ? response.value : [];
  const save = useAtomCommand(reviewEnvironment.saveReviewNotes);
  const deliver = useAtomCommand(reviewEnvironment.deliverReviewNotes);
  async function run(f: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try {
      await f();
      registry.refresh(query);
    } catch (e) {
      setNotice(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function update(record: ReviewCommentContextRecord, previous: string | null) {
    const answer = await save({
      environmentId,
      input: { threadId, notes: [{ record, previous }] },
    });
    if (answer._tag === "Failure") throw squashAtomCommandFailure(answer);
    setEditing(null);
    setSelected((ids) => [...new Set([...ids, record.contextId])]);
  }
  const captured = notes.filter((n) => selected.includes(n.record.contextId));
  return (
    <View className="gap-1 rounded-xl border border-border p-2">
      <Action label={gt("Refresh")} onPress={() => registry.refresh(query)} />
      {isReviewRecord(draft) && (
        <Action
          disabled={busy}
          label={gt("Share this comment")}
          onPress={() => void run(() => update(draft, null))}
        />
      )}
      {notes.map((n) => (
        <View key={n.record.contextId}>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: selected.includes(n.record.contextId) }}
            onPress={() =>
              setSelected((ids) =>
                ids.includes(n.record.contextId)
                  ? ids.filter((id) => id !== n.record.contextId)
                  : [...ids, n.record.contextId],
              )
            }
          >
            <Text className="text-foreground">
              {selected.includes(n.record.contextId) ? "☑" : "☐"} {n.record.filePath}{" "}
              {n.record.rangeLabel} · {n.record.text}
            </Text>
          </Pressable>
          <Action
            label={gt("Edit")}
            onPress={() => {
              setEditing(n);
              setText(n.record.text);
            }}
          />
        </View>
      ))}
      {editing && (
        <>
          <TextInput
            accessibilityLabel={gt("Review comment")}
            value={text}
            onChangeText={setText}
          />
          <Action
            label={gt("Save")}
            disabled={busy || !text.trim()}
            onPress={() =>
              void run(() => update({ ...editing.record, text: text.trim() }, editing.revision))
            }
          />
        </>
      )}
      {targets.map((t) => (
        <Pressable
          key={t.id}
          accessibilityRole="radio"
          accessibilityState={{ checked: target === t.id }}
          onPress={() => setTarget(t.id)}
        >
          <Text className="text-foreground">
            {target === t.id ? "●" : "○"} {t.title}
          </Text>
        </Pressable>
      ))}
      <Action
        label={gt("Send selected notes")}
        disabled={busy || !captured.length || !targets.some((t) => t.id === target)}
        onPress={() =>
          void run(async () => {
            const res = await deliver({
              environmentId,
              input: { sourceThreadId: threadId, targetThreadId: target, notes: captured },
            });
            if (res._tag === "Failure") throw squashAtomCommandFailure(res);
            setSelected([]);
            setNotice(gt("Review notes delivered."));
          })
        }
      />
      {!!notice && <Text accessibilityLiveRegion="polite">{notice}</Text>}
      {response._tag === "Failure" && <Text>{gt("Could not load review notes.")}</Text>}
    </View>
  );
}
