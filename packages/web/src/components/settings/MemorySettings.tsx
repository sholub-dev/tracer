import { useQuery, useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Loader2, Plus, Sparkles } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { formatRelative, formatShortDate } from "../../lib/format";
import { navigate } from "../../lib/hooks";
import { providerLabel } from "../../lib/providers";
import { useTRPC, useRpc } from "../../lib/trpc";
import { ProviderDot } from "../common/ProviderDot";
import { SegmentedControl } from "../common/SegmentedControl";
import { ConfirmButton, Section } from "./parts";

const PAGE = 10;
const ALL = "all";

type Memory = {
  id: number;
  toolName: string;
  note: string;
  reviewNote: string | null;
  source: string;
  sourceSessionId: string | null;
  sourceSessionTitle: string | null;
  lastUsedAt: number | null;
  createdAt: number;
};

function openSession(id: string) {
  navigate(`/debug/${id}`);
}

function Provenance({ memory }: { memory: Memory }) {
  if (memory.source === "user") return <>Added by you</>;
  if (!memory.sourceSessionId) return <>Learned in an earlier session</>;
  if (memory.sourceSessionTitle === null) return <>Learned in a session that is not on this device</>;
  return (
    <>
      Learned in{" "}
      <a
        href={`/debug/${memory.sourceSessionId}`}
        onClick={(e) => {
          e.preventDefault();
          openSession(memory.sourceSessionId!);
        }}
        className="text-primary underline underline-offset-2 hover:text-primary-hover"
      >
        {memory.sourceSessionTitle}
      </a>
    </>
  );
}

export function MemorySettings() {
  const trpc = useTRPC();
  const utils = useRpc();

  const { data: types } = useQuery(trpc.provider.getRegisteredTypes.queryOptions());
  const optimize = useMutation(trpc.memory.optimize.mutationOptions({
    onSuccess: (data, { toolName }) => {
      utils.cache.invalidateQueries(utils.trpc.memory.list.queryFilter());
      const { kept, updated, deleted } = data.stats;
      if (data.success) toast.success(`Optimized ${labelOf(toolName)}: kept ${kept}, updated ${updated}, deleted ${deleted}`);
      else toast.error(data.error ?? "Optimization failed");
    },
    onError: (e) => toast.error(e.message),
  }));

  const [filter, setFilter] = useState(ALL);
  const [page, setPage] = useState(0);
  const { data: memories, isLoading } = useQuery(trpc.memory.list.queryOptions({ source: filter === ALL ? undefined : filter, page, size: PAGE }));
  const [adding, setAdding] = useState(false);

  const labels = useMemo(
    () => new Map<string, string>([["unified", "Unified"], ...(types ?? []).map((t) => [t.type, providerLabel(t.type, t.label)] as [string, string])]),
    [types],
  );
  const labelOf = (toolName: string) => labels.get(toolName) ?? toolName;

  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of types ?? []) m.set(t.type, 0);
    for (const { source, n } of memories?.counts ?? []) m.set(source, n);
    return m;
  }, [memories, types]);

  const total = memories?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const current = memories?.page ?? 0;
  const start = current * PAGE;
  const rows = memories?.rows ?? [];
  const optimizing = optimize.isPending;

  return (
    <Section title="Memory" description="Tracer learns reusable techniques from investigations and considers relevant notes in new chats.">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          label="Filter memories by source"
          value={filter}
          onValueChange={(v) => {
            setFilter(v);
            setPage(0);
          }}
          options={[[ALL, memories?.counts.reduce((sum, item) => sum + item.n, 0) ?? 0] as const, ...counts].map(([key, n]) => ({
            value: key,
            label: (
              <>
                {key === ALL ? "All" : labelOf(key)} <span>{n}</span>
              </>
            ),
          }))}
          className="max-w-full overflow-x-auto"
        />
        <span className="flex-1" />
        {filter !== ALL && (
          <Button variant="outline" size="sm" disabled={total === 0 || optimizing} onClick={() => optimize.mutate({ toolName: filter })}>
            {optimizing ? <Loader2 className="animate-spin" /> : <Sparkles />}
            {optimizing ? "Optimizing" : "Optimize"}
          </Button>
        )}
        <Button size="sm" onClick={() => setAdding(true)}>
          <Plus />
          Add memory
        </Button>
      </div>

      <div className="overflow-hidden rounded-lg border bg-card">
        {isLoading ? (
          <div className="space-y-3 px-4 py-4">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : rows.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            No memories yet. The agent saves notes here as it learns from tool usage.
          </p>
        ) : (
          <ul className="divide-y">
            {rows.map((m) => (
              <MemoryRow key={m.id} memory={m} label={labelOf(m.toolName)} />
            ))}
          </ul>
        )}
        {total > 0 && (
          <div className="flex items-center gap-2 border-t px-4 py-2.5">
            <p className="flex-1 text-[13px]/[18px] text-muted-foreground">
              Showing {start + 1}–{start + rows.length} of {total.toLocaleString()}
            </p>
            <Button variant="outline" size="sm" disabled={current === 0} onClick={() => setPage(current - 1)}>
              Previous
            </Button>
            <Button variant="outline" size="sm" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
              Next
            </Button>
          </div>
        )}
      </div>

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent showCloseButton={false} className="sm:max-w-lg">
          {adding && (
            <AddMemoryForm
              initialProvider={filter === ALL ? "unified" : filter}
              options={[...labels]}
              onDone={() => setAdding(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </Section>
  );
}

function MemoryRow({ memory, label }: { memory: Memory; label: string }) {
  const trpc = useTRPC();
  const utils = useRpc();
  const update = useMutation(trpc.memory.update.mutationOptions({ onSuccess: () => utils.cache.invalidateQueries(utils.trpc.memory.list.queryFilter()) }));
  const remove = useMutation(trpc.memory.remove.mutationOptions({
    onSuccess: () => {
      utils.cache.invalidateQueries(utils.trpc.memory.list.queryFilter());
      toast("Memory deleted");
    },
    onError: (e) => toast.error(e.message),
  }));
  const [draft, setDraft] = useState<string | null>(null);

  if (draft !== null) {
    return (
      <li className="px-4 py-3">
        <form
          className="space-y-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!draft.trim()) return;
            try {
              await update.mutateAsync({ id: memory.id, note: draft.trim() });
              setDraft(null);
              toast.success("Memory updated");
            } catch (err) {
              toast.error(err instanceof Error ? err.message : "Update failed");
            }
          }}
        >
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="Memory"
            className="min-h-20 bg-card text-sm"
            autoFocus
          />
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={!draft.trim() || update.isPending}>
              {update.isPending && <Loader2 className="animate-spin" />}
              Save
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={update.isPending} onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className="group/row flex items-start gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm break-words">{memory.note}</p>
        {memory.reviewNote && <p className="mt-0.5 text-[13px]/[18px] text-muted-foreground italic">{memory.reviewNote}</p>}
        <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <ProviderDot provider={memory.toolName} />
          {label} · {formatShortDate(memory.createdAt)}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          <Provenance memory={memory} /> · {memory.lastUsedAt ? `Last used ${formatRelative(memory.lastUsedAt)}` : "Not used yet"}
        </p>
      </div>
      <div className="-my-0.5 flex shrink-0 gap-1 transition-opacity duration-150 group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:hover)]:opacity-0">
        <Button variant="ghost" size="xs" onClick={() => setDraft(memory.note)} aria-label={`Edit memory: ${memory.note}`}>
          Edit
        </Button>
        <ConfirmButton
          size="xs"
          trigger="Delete"
          triggerLabel={`Delete memory: ${memory.note}`}
          title="Delete this memory?"
          description="The agent will no longer read it before answering."
          action="Delete"
          disabled={remove.isPending}
          onConfirm={() => remove.mutate({ id: memory.id })}
        />
      </div>
    </li>
  );
}

function AddMemoryForm({ initialProvider, options, onDone }: { initialProvider: string; options: [string, string][]; onDone: () => void }) {
  const trpc = useTRPC();
  const utils = useRpc();
  const create = useMutation(trpc.memory.create.mutationOptions({
    onSuccess: () => {
      utils.cache.invalidateQueries(utils.trpc.memory.list.queryFilter());
      toast.success("Memory added");
      onDone();
    },
    onError: (e) => toast.error(e.message),
  }));
  const [provider, setProvider] = useState(initialProvider);
  const [note, setNote] = useState("");

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (note.trim()) create.mutate({ toolName: provider, note: note.trim() });
      }}
    >
      <DialogHeader>
        <DialogTitle>Add memory</DialogTitle>
        <DialogDescription>Write one lesson in plain words. The agent reads it before every question.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Label htmlFor="memory-source" className="text-[13px]/[18px]">
          Source
        </Label>
        <Select value={provider} onValueChange={setProvider}>
          <SelectTrigger id="memory-source" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            {options.map(([value, label]) => (
              <SelectItem key={value} value={value}>
                <ProviderDot provider={value} />
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="memory-text" className="text-[13px]/[18px]">
          Note
        </Label>
        <Textarea
          id="memory-text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Reusable lesson or pattern"
          className="min-h-24"
          autoFocus
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={create.isPending} onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!note.trim() || create.isPending}>
          {create.isPending && <Loader2 className="animate-spin" />}
          Add memory
        </Button>
      </DialogFooter>
    </form>
  );
}
