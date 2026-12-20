import { useQuery, useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { useTRPC } from "../../lib/trpc";
import { useGcpAuthStatus, useInvalidateProviders, useProviderPings } from "../../lib/hooks";
import { ConnectionRow, Group, Section, SkeletonRows } from "./parts";
import { PROVIDER_NOTES } from "./notes";
import { GcloudHint, GcpProjectField } from "./GcpProjectField";

const DETAIL: Record<string, (c: Record<string, string>) => string> = {
  newrelic: (c) => (c.accountId ? `Account ${c.accountId} · NRQL` : "NRQL queries"),
  posthog: (c) => (c.projectId ? `Project ${c.projectId} · HogQL` : "HogQL queries"),
  gcp: (c) => (c.projectId ? `${c.projectId} · Logging and Monitoring` : "Logging and Monitoring"),
};

export function DataSourcesSettings() {
  const trpc = useTRPC();
  const invalidate = useInvalidateProviders();
  const { data: configs, isLoading: configsLoading } = useQuery(trpc.provider.getConfigs.queryOptions());
  const { data: types, isLoading: typesLoading } = useQuery(trpc.provider.getRegisteredTypes.queryOptions());
  const { data: pings, isError: pingsFailed } = useProviderPings({ fresh: true });
  const auth = useGcpAuthStatus();

  const saveConfig = useMutation(trpc.provider.saveConfig.mutationOptions({ onSuccess: invalidate }));
  const removeConfig = useMutation(trpc.provider.removeConfig.mutationOptions({ onSuccess: invalidate }));
  const pending = saveConfig.isPending || removeConfig.isPending;

  return (
    <Section title="Data sources" description="Where the agent runs its queries. One agent queries them all.">
      <Group>
        {configsLoading || typesLoading
          ? <SkeletonRows count={3} />
          : (types ?? []).map(({ type, label, configFields }) => {
              const config = configs?.find((c) => c.type === type)?.config;
              const ping = pings?.find((p) => p.type === type);
              const configured = !!config;
              // The stored flag from the last server check goes stale; only a ping answer counts.
              const checking = configured && !ping && !pingsFailed;
              const connected = !!ping?.ok;
              const pingError = ping && !ping.ok ? ping.error : undefined;
              const isGcp = type === "gcp";

              return (
                <ConnectionRow
                  key={type}
                  name={label}
                  provider={type}
                  detail={DETAIL[type]?.(config ?? {})}
                  tone={connected ? "ok" : configured && !checking ? "warn" : "off"}
                  status={connected ? "Connected" : checking ? "Checking…" : configured ? "Connection failed" : "Not connected"}
                  warning={configured && !connected && !checking ? pingError : undefined}
                  connected={configured}
                  fields={configFields}
                  existingConfig={config ?? null}
                  note={PROVIDER_NOTES[type]}
                  pending={pending}
                  onSave={configFields.length ? (values) => saveConfig.mutateAsync({ type, config: values }) : undefined}
                  onConnect={configFields.length ? undefined : () => saveConfig.mutateAsync({ type, config: {} })}
                  remove={{
                    label: "Disconnect",
                    past: "disconnected",
                    title: `Disconnect ${label}?`,
                    description: "The agent stops querying it. Monitors that use it pause.",
                    onConfirm: () => removeConfig.mutateAsync(type),
                  }}
                  extra={
                    isGcp &&
                    (auth.data && !auth.data.ok ? (
                      <GcloudHint message={auth.data.message} />
                    ) : (
                      <div className="sm:w-1/2 sm:pr-2">
                        <GcpProjectField
                          value={config?.projectId ?? ""}
                          disabled={pending}
                          onChange={(projectId) => saveConfig.mutate({ type: "gcp", config: { ...config, projectId } }, { onError: (e) => toast.error(e.message) })}
                        />
                      </div>
                    ))
                  }
                />
              );
            })}
      </Group>
    </Section>
  );
}
