export const tuteeViews = [
  "dashboard",
  "schedule",
  "requests",
  "attendance",
  "support",
] as const;

export type TuteeView = (typeof tuteeViews)[number];
