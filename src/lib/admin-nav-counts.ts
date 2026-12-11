export type NavCountKey =
  | "activity"
  | "signupRequests"
  | "tutorApplications"
  | "tutorRequests"
  | "tuteeRequests"
  | "studentSupport"
  | "sessionFlags"
  | "crewReview"
  | "approvals";

export type NavQueueCounts = Partial<Record<NavCountKey, number>>;
