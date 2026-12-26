"use client";

import { useContext } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { useReadOnly } from "./read-only";
import {
  RequestInvalidity,
  useRequestInvalidityOpener,
  type InvalidityRecord,
} from "./request-invalidity";

type Props = {
  record: InvalidityRecord;
  name: string;
  canFlag: boolean;
  coordinator?: boolean;
};

/** Mount these adapters only for staff. Refreshes fetch the exact row once while
 * invalidating distinct sibling caches in parallel before adopting its version. */
export function ApplicationInvalidityControls(props: Props) {
  const t = useTranslations("requestInvalidity");
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const mutation = api.admin.setApplicationInvalidity.useMutation();
  return (
    <RequestInvalidity
      {...props}
      reviewKey={`application:${props.record.id}`}
      onCommit={mutation.mutateAsync}
      onRefresh={async () => {
        const rows = await refreshAndRead(
          utils.admin.tutorApplications,
          undefined,
          [
            () => invalidateAndReport(utils.interviewManagement.options),
            // Invalid interview rows must leave the tutor's shared task/list cache.
            () => invalidateAndReport(utils.tutor.myInterviews),
          ],
          {
            queryClient,
            queryKey: resolveTrpcQueryKey(
              api.admin.tutorApplications,
              undefined,
            ),
          },
        );
        const fresh = rows.find((row) => row.id === props.record.id);
        if (!fresh) throw new Error(t("missing"));
        return fresh;
      }}
    />
  );
}

export function useStudentRequestInvalidity(props: Props) {
  const t = useTranslations("requestInvalidity");
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const readOnly = useReadOnly();
  const openReview = useRequestInvalidityOpener();
  const mutation = api.studentWorkflow.setRequestInvalidity.useMutation();
  if (readOnly || !props.canFlag || !openReview) return null;
  return {
    label: t(props.record.isInvalid ? "review" : "flag"),
    open: () =>
      openReview({
        ...props,
        reviewKey: `survey:${props.record.id}`,
        onCommit: mutation.mutateAsync,
        onRefresh: async () => {
          const rows = await refreshAndRead(
            utils.studentWorkflow.adminRequests,
            undefined,
            [() => invalidateAndReport(utils.admin.tutees)],
            {
              queryClient,
              queryKey: resolveTrpcQueryKey(
                api.studentWorkflow.adminRequests,
                undefined,
              ),
            },
          );
          const fresh = rows.find((row) => row.id === props.record.id);
          if (!fresh) throw new Error(t("missing"));
          return fresh;
        },
      }),
  };
}

export function StudentRequestInvalidityControls(props: Props) {
  const t = useTranslations("requestInvalidity");
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const mutation = api.studentWorkflow.setRequestInvalidity.useMutation();
  return (
    <RequestInvalidity
      {...props}
      reviewKey={`survey:${props.record.id}`}
      onCommit={mutation.mutateAsync}
      onRefresh={async () => {
        const rows = await refreshAndRead(
          utils.studentWorkflow.adminRequests,
          undefined,
          [() => invalidateAndReport(utils.admin.tutees)],
          {
            queryClient,
            queryKey: resolveTrpcQueryKey(
              api.studentWorkflow.adminRequests,
              undefined,
            ),
          },
        );
        const fresh = rows.find((row) => row.id === props.record.id);
        if (!fresh) throw new Error(t("missing"));
        return fresh;
      }}
    />
  );
}

export function useSignupInvalidity(props: Props) {
  const t = useTranslations("requestInvalidity");
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const readOnly = useReadOnly();
  const openReview = useRequestInvalidityOpener();
  const mutation = api.admin.setSignupInvalidity.useMutation();
  if (readOnly || !props.canFlag || !openReview) return null;
  return {
    label: t(props.record.isInvalid ? "review" : "flag"),
    open: () =>
      openReview({
        ...props,
        reviewKey: `signup:${props.record.id}`,
        onCommit: mutation.mutateAsync,
        onRefresh: async () => {
          const rows = await refreshAndRead(
            utils.admin.tutees,
            undefined,
            [() => invalidateAndReport(utils.studentWorkflow.adminRequests)],
            {
              queryClient,
              queryKey: resolveTrpcQueryKey(api.admin.tutees, undefined),
            },
          );
          const fresh = rows.find((row) => row.id === props.record.id);
          if (!fresh) throw new Error(t("missing"));
          return fresh;
        },
      }),
  };
}

export function SignupInvalidityControls(props: Props) {
  const t = useTranslations("requestInvalidity");
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const mutation = api.admin.setSignupInvalidity.useMutation();
  return (
    <RequestInvalidity
      {...props}
      reviewKey={`signup:${props.record.id}`}
      onCommit={mutation.mutateAsync}
      onRefresh={async () => {
        const rows = await refreshAndRead(
          utils.admin.tutees,
          undefined,
          [() => invalidateAndReport(utils.studentWorkflow.adminRequests)],
          {
            queryClient,
            queryKey: resolveTrpcQueryKey(api.admin.tutees, undefined),
          },
        );
        const fresh = rows.find((row) => row.id === props.record.id);
        if (!fresh) throw new Error(t("missing"));
        return fresh;
      }}
    />
  );
}
