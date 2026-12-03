export type NavCountKey =
  | "activity"
  | "signupRequests"
  | "tutorApplications"
  | "tutorRequests"
  | "tuteeRequests"
  | "studentSupport"
  | "sessionFlags"
  | "approvals";

export type NavQueueCounts = Partial<Record<NavCountKey, number>>;
