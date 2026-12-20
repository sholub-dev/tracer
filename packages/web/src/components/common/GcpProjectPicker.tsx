import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SearchableOptions } from "@/components/common/SearchableSelect";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useGcpProjectOptions, useInvalidateProviders } from "../../lib/hooks";
import { useTRPC } from "../../lib/trpc";

interface GcpProjectPickerProps {
  projectId: string;
  existingConfig: Record<string, string>;
}

export function GcpProjectPicker({ projectId, existingConfig }: GcpProjectPickerProps) {
  const trpc = useTRPC();
  const [open, setOpen] = useState(false);

  const { options, isLoading } = useGcpProjectOptions(open);
  const saveConfig = useMutation(trpc.provider.saveConfig.mutationOptions({
    onSuccess: useInvalidateProviders(),
    onError: (e) => toast.error(e.message),
  }));

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={projectId || "Select GCP project"}
          className={cn(
            "max-w-[16ch] truncate rounded-sm text-xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50",
            open && "text-primary",
          )}
        >
          {projectId || "select project"}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-72 p-0">
        <SearchableOptions
          options={options}
          value={projectId}
          loading={isLoading}
          storageKey="gcp-projectId"
          searchLabel="Search projects"
          onSelect={(value) => {
            saveConfig.mutate({ type: "gcp", config: { ...existingConfig, projectId: value } });
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
