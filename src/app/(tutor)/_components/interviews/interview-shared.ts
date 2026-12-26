import { type RouterOutputs } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";

export type InterviewStatus =
  | "PENDING"
  | "INTERVIEW"
  | "ACCEPTED"
  | "REJECTED"
  | "RECALLED";

export type TutorInterview = RouterOutputs["tutor"]["myInterviews"][number];

export function localizeInterviewError(
  error: ClientErrorLike,
  locale: string,
  t: (key: string) => string,
  preservedMessages?: readonly string[],
): string {
  const message = error?.message;
  if (message && preservedMessages?.includes(message)) return message;
  return localizeAccountErrorOrFallback(
    message,
    locale,
    formatClientError(error, t),
  );
}
