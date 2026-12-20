import { useQuery } from "@tanstack/react-query";
import { UNIFIED_SCOPE } from "@tracer-sh/shared";
import { GcpProjectPicker } from "@/components/common/GcpProjectPicker";
import { useTRPC } from "../../lib/trpc";
import { WEB_CONFIG } from "../../lib/config";
import { providerLabel, sortProviders } from "../../lib/providers";
import { SegmentedControl } from "../common/SegmentedControl";
import { useProviderPings } from "../../lib/hooks";

/** An outage never widens a person's choice to other sources. */
export function useEffectiveScope(activeProvider: string | null) {
  return activeProvider ?? UNIFIED_SCOPE;
}

interface SourcesToggleProps {
  activeProvider: string | null;
  onToggle: (type: string) => void;
}

export function SourcesToggle({ activeProvider, onToggle }: SourcesToggleProps) {
  const trpc = useTRPC();
  const { data, pending } = useProviderPings();
  const connected = data && sortProviders(data.filter(p => p.ok));
  const { data: configs } = useQuery(trpc.provider.getConfigs.queryOptions(undefined, { staleTime: WEB_CONFIG.sourcesStaleMs }));
  const scope = useEffectiveScope(activeProvider);
  const gcpConfig = configs?.find((c) => c.type === "gcp")?.config ?? null;

  if (!connected?.length && scope === UNIFIED_SCOPE) return null;

  const options = [{ value: UNIFIED_SCOPE, label: "All sources" }, ...(connected ?? []).map((p) => ({ value: p.type, label: providerLabel(p.type) }))];

  if (!options.some(o => o.value === scope)) options.push({ value: scope, label: providerLabel(scope) + (!configs || pending.includes(scope) ? " (checking)" : " (unavailable)") });
  return (
    <>
      <SegmentedControl label="Data sources" value={scope} onValueChange={onToggle} options={options} className="shrink-0" />
      {scope === "gcp" && gcpConfig && (
        <GcpProjectPicker projectId={gcpConfig.projectId ?? ""} existingConfig={gcpConfig} />
      )}
    </>
  );
}
