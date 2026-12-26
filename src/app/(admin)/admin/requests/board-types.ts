import type { ReactNode } from "react";
import type { RequestTab } from "~/lib/signup-request-groups";
import type { RouterOutputs } from "~/trpc/react";

export type Row = RouterOutputs["studentWorkflow"]["adminRequests"][number];

export type Tutor = {
  id: string;
  englishName: string;
  user?: { username: string | null } | null;
};

export type AssignmentEntry =
  | { kind: "assigned"; pairing: Row["pairings"][number] }
  | {
      kind: "dropped";
      subject: Row["subjects"][number];
      drop: NonNullable<Row["droppedSubjects"]>[number];
    }
  | { kind: "subject"; subject: Row["subjects"][number]; assigned: boolean };

export type ResendFeedback =
  | { kind: "sent" | "failed" }
  | { kind: "error"; message: string };

export type AdditionalRequestEntry = {
  id: string;
  /** Original source identity can differ from the list's presentation key. */
  sourceId?: string;
  submittedAt: Date;
  group: RequestTab;
  /** The board supplies the ordinal after merging, filtering and priority sorting. */
  content: ReactNode | ((order: number) => ReactNode);
  invalid?: boolean;
  unverified?: boolean;
};

export type StudentRequestBoardProps = {
  additionalEntries?: AdditionalRequestEntry[];
  additionalLoading?: boolean;
  viewScope?: string;
  viewScopeLoading?: boolean;
  viewDenied?: boolean;
};
