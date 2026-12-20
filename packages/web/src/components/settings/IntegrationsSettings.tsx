import { useQuery, useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useTRPC, useRpc } from "../../lib/trpc";
import { IS_IOS } from "../../lib/platform";
import { ConnectionRow, Group, Row, Section, SkeletonRows, Status, type ConfigField } from "./parts";
import { JIRA_NOTE, SLACK_NOTE } from "./notes";

// Classic Atlassian API token: it uses the account's Jira permissions; Tracer limits actions at the tool layer.
const JIRA_FIELDS: ConfigField[] = [
  { key: "domain", label: "Domain (yourco → yourco.atlassian.net)", type: "text" },
  { key: "email", label: "Email", type: "text" },
  { key: "apiToken", label: "API token", type: "password" },
];

const SLACK_FIELDS: ConfigField[] = [
  { key: "webhookUrl", label: "Webhook URL", type: "password" },
  { key: "mentions", label: "Tag on every alert (member IDs, @here, @channel)", type: "text", required: false },
];

export function IntegrationsSettings() {
  const trpc = useTRPC();
  const utils = useRpc();
  const jira = useQuery(trpc.integrations.getJira.queryOptions());
  const slack = useQuery(trpc.integrations.getSlack.queryOptions());
  const onJira = { onSuccess: () => utils.cache.invalidateQueries(utils.trpc.integrations.getJira.queryFilter()) };
  const onSlack = { onSuccess: () => utils.cache.invalidateQueries(utils.trpc.integrations.getSlack.queryFilter()) };
  const saveJira = useMutation(trpc.integrations.saveJira.mutationOptions(onJira));
  const removeJira = useMutation(trpc.integrations.removeJira.mutationOptions(onJira));
  const saveSlack = useMutation(trpc.integrations.saveSlack.mutationOptions(onSlack));
  const removeSlack = useMutation(trpc.integrations.removeSlack.mutationOptions(onSlack));

  const slackOn = !!slack.data?.configured;
  const jiraOn = !!jira.data?.configured;
  const jiraDomain = jira.data?.config?.domain;

  return (
    <Section title="Integrations" description="Monitor notifications and connected services.">
      <Group>
        {slack.isLoading || jira.isLoading ? (
          <SkeletonRows count={2} />
        ) : (
          <>
            <ConnectionRow
              name="Slack"
              detail="Posts monitor analyses to your channel"
              tone={slackOn ? "ok" : "off"}
              status={slackOn ? "Connected" : "Not connected"}
              connected={slackOn}
              keepsMaskedSecrets
              fields={SLACK_FIELDS}
              existingConfig={slack.data?.config ?? null}
              note={SLACK_NOTE}
              pending={saveSlack.isPending || removeSlack.isPending}
              onSave={(v) => saveSlack.mutateAsync({ webhookUrl: v.webhookUrl ?? "", mentions: v.mentions ?? "" })}
              remove={{
                label: "Disconnect",
                past: "disconnected",
                title: "Disconnect Slack?",
                description: "Monitors stop posting their findings to Slack.",
                onConfirm: () => removeSlack.mutateAsync(),
              }}
            />
            <ConnectionRow
              name="Jira"
              detail={jiraDomain ? (jiraDomain.includes(".") ? jiraDomain : `${jiraDomain}.atlassian.net`) : "Unavailable to investigations"}
              tone={jiraOn ? "ok" : "off"}
              status={jiraOn ? "Connected" : "Not connected"}
              connected={jiraOn}
              keepsMaskedSecrets
              fields={JIRA_FIELDS}
              existingConfig={jira.data?.config ?? null}
              note={JIRA_NOTE}
              pending={saveJira.isPending || removeJira.isPending}
              onSave={(v) => saveJira.mutateAsync({ domain: v.domain ?? "", email: v.email ?? "", apiToken: v.apiToken ?? "" })}
              remove={{
                label: "Disconnect",
                past: "disconnected",
                title: "Disconnect Jira?",
                description: "Tracer will remove the saved Jira connection.",
                onConfirm: () => removeJira.mutateAsync(),
              }}
            />
            <AlertTriageRow />
          </>
        )}
      </Group>
      {!IS_IOS && <AgentSkillGroup />}
    </Section>
  );
}

function AlertTriageRow() {
  const trpc = useTRPC();
  const utils = useRpc();
  const { data: enabled } = useQuery(trpc.settings.getAlertTriage.queryOptions());
  const { data: providers } = useQuery(trpc.provider.list.queryOptions());
  const save = useMutation(trpc.settings.setAlertTriage.mutationOptions({ onSettled: () => utils.cache.invalidateQueries(utils.trpc.settings.getAlertTriage.queryFilter()) }));
  if (enabled === undefined || !providers) return <SkeletonRows count={1} />;
  if (!providers.some((p) => p.type === "newrelic" && p.connected)) return null;
  return (
    <Row
      htmlFor="alert-triage"
      label="Alert triage"
      className="items-start"
      description={
        <p>
          For monitors on NrAiIncident, Tracer checks each issue and reports whether the signal stopped, is ongoing,
          has recurred or remains unclear. Tracer can recheck ongoing issues and notify you in Slack when connected.
          It never acknowledges or closes issues in New Relic.
        </p>
      }
      control={
        <Switch
          id="alert-triage"
          checked={enabled}
          disabled={save.isPending}
          onCheckedChange={(v) => {
            utils.cache.setQueryData(utils.trpc.settings.getAlertTriage.queryKey(undefined), v);
            save.mutate({ enabled: v }, {
              onSuccess: () => toast(v ? "Alert triage is on" : "Alert triage is off"),
              onError: (e) => toast.error(e.message),
            });
          }}
          className="mt-0.5"
        />
      }
    />
  );
}

const SKILL_LABELS = { claude: "Claude Code", cursor: "Cursor" } as const;
const SKILL_STATE = {
  installed: { tone: "ok", text: "Installed" },
  outdated: { tone: "warn", text: "Update available" },
  missing: { tone: "off", text: "Not installed" },
} as const;

function AgentSkillGroup() {
  const trpc = useTRPC();
  const utils = useRpc();
  const status = useQuery(trpc.skill.status.queryOptions());
  const install = useMutation(trpc.skill.install.mutationOptions({
    onSettled: () => utils.cache.invalidateQueries(utils.trpc.skill.status.queryFilter()),
    onSuccess: (_, target) => toast.success(`Installed in ${SKILL_LABELS[target]}`),
    onError: (e) => toast.error(e.message),
  }));

  return (
    <Group title="Agent skill">
      {status.error && <p className="px-4 py-3 text-[13px]/[18px] text-destructive">{status.error.message}</p>}
      {status.isLoading && (
        <div className="flex min-h-14 items-center px-4 py-3">
          <Skeleton className="h-4 w-48" />
        </div>
      )}
      {status.data?.map((s) => {
        const state = SKILL_STATE[s.state];
        const busy = install.isPending && install.variables === s.target;
        return (
          <Row
            key={s.target}
            label={SKILL_LABELS[s.target]}
            description={
              <>
                Run Tracer investigations from {s.target === "claude" ? "your terminal" : "the editor chat"}
                <span className="mt-0.5 block truncate font-mono text-xs">{s.path}</span>
              </>
            }
            control={
              <div className="flex items-center gap-4">
                <Status tone={state.tone}>{state.text}</Status>
                {s.state !== "installed" && (
                  <Button variant="outline" size="sm" disabled={install.isPending} onClick={() => install.mutate(s.target)}>
                    {busy && <Loader2 className="animate-spin" />}
                    {s.state === "outdated" ? (busy ? "Updating" : "Update") : busy ? "Installing" : "Install"}
                  </Button>
                )}
              </div>
            }
          />
        );
      })}
    </Group>
  );
}
