"use client";

import { useContext, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { TRPCReactProvider } from "~/trpc/react";
import { ProfileCompletionGate } from "./profile-completion-gate";
import { StudentPolicyGate } from "./student-policy-gate";

/** Loaded dynamically only for signed-in visitors so public routes ship 0 KB of
 * gate UI, markdown parsers, Zod schemas, or tRPC/React Query bundles. */
export function SignedInGatesInner({ identity }: { identity?: string }) {
  const [policyBlocking, setPolicyBlocking] = useState(true);
  const existingQueryClient = useContext(QueryClientContext);
  const gates = (
    <>
      <StudentPolicyGate onBlockingChange={setPolicyBlocking} />
      <ProfileCompletionGate deferred={policyBlocking} />
    </>
  );
  if (existingQueryClient) return gates;
  return (
    <TRPCReactProvider identity={identity ?? "signed-in"}>
      {gates}
    </TRPCReactProvider>
  );
}
