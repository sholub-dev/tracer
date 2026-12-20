import { useQuery, useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useTRPC, useRpc } from "../../lib/trpc";
import { Group, Row, Section } from "./parts";

const TIMEZONES = [
  "Pacific/Auckland",
  "Australia/Sydney",
  "Asia/Tokyo",
  "Asia/Shanghai",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Europe/Moscow",
  "Europe/Berlin",
  "UTC",
  "Europe/London",
  "America/Sao_Paulo",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Pacific/Honolulu",
];

function tzLabel(tz: string): string {
  const part = (style: "short" | "shortOffset") =>
    new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: style })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value ?? "";
  try {
    return `${part("short")} (${part("shortOffset")})`;
  } catch {
    return tz;
  }
}

const LIMITS = [
  { key: "directModeMaxSteps", label: "Steps per answer", description: "Optional model step budget. Use 0 to let the agent decide when to finish.", min: 0, max: Number.MAX_SAFE_INTEGER },
  { key: "thinkingBudgetGoogle", label: "Thinking budget, Google", description: "Tokens the model may spend reasoning before it answers", min: 0, max: 100000 },
  { key: "thinkingBudgetAnthropic", label: "Thinking budget, Anthropic", description: "Tokens the model may spend reasoning before it answers", min: 0, max: 100000 },
] as const;

type LimitKey = (typeof LIMITS)[number]["key"];
// An emptied field stays "" until the user types a number, so it never submits as 0.
type Values = { timezone: string } & Record<LimitKey, number | "">;

const ANTHROPIC_MIN_BUDGET = 1024;

const limitError = (l: (typeof LIMITS)[number], v: number | "") => {
  if (l.key === "directModeMaxSteps") return v !== "" && Number.isSafeInteger(v) && v >= 0 ? null : "Enter 0 or a positive whole number";
  if (v === "" || !Number.isInteger(v) || v < l.min || v > l.max) return `Enter a whole number from ${l.min} to ${l.max}`;
  // The server rejects a smaller Anthropic budget; 0 turns thinking off.
  if (l.key === "thinkingBudgetAnthropic" && v > 0 && v < ANTHROPIC_MIN_BUDGET) return `Enter 0 or at least ${ANTHROPIC_MIN_BUDGET}`;
  return null;
};

export function AgentSettings() {
  const trpc = useTRPC();
  const utils = useRpc();
  const { data: config } = useQuery(trpc.settings.getAgentConfig.queryOptions());
  const save = useMutation(trpc.settings.saveAgentConfig.mutationOptions({
    onSuccess: () => {
      utils.cache.invalidateQueries(utils.trpc.settings.getAgentConfig.queryFilter());
      toast.success("Agent settings saved");
    },
    onError: (e) => toast.error(e.message),
  }));
  // Edits sit over the saved config, so a refetch never wipes what the user typed meanwhile.
  const [edits, setEdits] = useState<Partial<Values>>({});
  const values: Values | null = config ? { ...config, ...edits } : null;
  const errors = values && Object.fromEntries(LIMITS.map((l) => [l.key, limitError(l, values[l.key])]));

  const dirty = !!config && !!values && (Object.keys(values) as (keyof Values)[]).some((k) => values[k] !== config[k]);
  const invalid = !!errors && Object.values(errors).some(Boolean);
  const set = <K extends keyof Values>(key: K, value: Values[K]) => setEdits((e) => ({ ...e, [key]: value }));

  const zones = values && !TIMEZONES.includes(values.timezone) ? [...TIMEZONES, values.timezone] : TIMEZONES;

  return (
    <Section title="Agent" description="How long the agent may work on a question and how it reads time.">
      <form
        className="space-y-6"
        onSubmit={(e) => {
          e.preventDefault();
          if (values && dirty && !invalid) save.mutate(values as Parameters<typeof save.mutate>[0]);
        }}
      >
        <Group>
          <Row
            label="Time zone"
            description="Used for dates in answers, query time zones, timers and times in Slack"
            htmlFor="timezone"
            control={
              values ? (
                <Select value={values.timezone} onValueChange={(v) => set("timezone", v)}>
                  <SelectTrigger id="timezone" className="w-full bg-card sm:w-48">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end" position="popper">
                    {zones.map((tz) => (
                      <SelectItem key={tz} value={tz}>
                        {tzLabel(tz)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Skeleton className="h-9 w-48" />
              )
            }
          />
          {LIMITS.map((l) => (
            <Row
              key={l.key}
              label={l.label}
              description={l.description}
              htmlFor={l.key}
              control={
                values ? (
                  <div className="flex flex-col items-end gap-1">
                    <Input
                      id={l.key}
                      type="number"
                      inputMode="numeric"
                      min={l.min}
                      max={l.max}
                      value={values[l.key]}
                      onChange={(e) => set(l.key, e.target.value === "" ? "" : Number(e.target.value))}
                      aria-invalid={!!errors?.[l.key] || undefined}
                      className="w-28 bg-card text-right"
                    />
                    {errors?.[l.key] && <p role="alert" className="text-xs text-destructive">{errors[l.key]}</p>}
                  </div>
                ) : (
                  <Skeleton className="h-9 w-28" />
                )
              }
            />
          ))}
        </Group>
        <div className="flex items-center justify-end gap-3">
          <Button type="submit" disabled={!dirty || invalid || save.isPending}>
            {save.isPending && <Loader2 className="animate-spin" />}
            {save.isPending ? "Saving" : "Save changes"}
          </Button>
        </div>
      </form>
    </Section>
  );
}
