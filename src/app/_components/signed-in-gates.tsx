"use client";

import { useState } from "react";
import { ProfileCompletionGate } from "./profile-completion-gate";
import { StudentPolicyGate } from "./student-policy-gate";

/** Coordinates global signed-in gates so policy review and required profile
 * completion never open competing top-level dialogs simultaneously. */
export function SignedInGates() {
  const [policyBlocking, setPolicyBlocking] = useState(true);
  return (
    <>
      <StudentPolicyGate onBlockingChange={setPolicyBlocking} />
      <ProfileCompletionGate deferred={policyBlocking} />
    </>
  );
}
