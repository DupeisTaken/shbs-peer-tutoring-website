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
  // Never synthesize a placeholder identity (e.g. "signed-in") that diverges from
  // /api/session-identity and forces an infinite reload loop.
  if (!identity) return null;
  return (
    <TRPCReactProvider identity={identity}>
      {gates}
    </TRPCReactProvider>
  );
}
