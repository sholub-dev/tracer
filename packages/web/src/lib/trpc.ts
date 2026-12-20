import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createTRPCContext } from "@trpc/tanstack-react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@tracer-sh/server/router";

export type RouterOutputs = inferRouterOutputs<AppRouter>;
export const { TRPCProvider, useTRPC, useTRPCClient } = createTRPCContext<AppRouter>();

export function useRpc() {
  const cache = useQueryClient();
  const trpc = useTRPC();
  const client = useTRPCClient();
  return useMemo(() => ({ cache, trpc, client }), [cache, trpc, client]);
}
