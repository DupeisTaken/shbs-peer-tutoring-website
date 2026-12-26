export type MeetingStatus =
  | "PRESENT"
  | "EXCUSED_ABSENT"
  | "UNEXCUSED_ABSENT"
  | "EXEMPT";

export type TutorOption = {
  id: string;
  englishName: string;
  username?: string | null;
  active: boolean;
  status: string;
  user?: { createdAt?: Date | string | null } | null;
};

export type MeetingRecord = {
  id: string;
  title: string;
  date: Date;
  attendances: {
    tutorId: string;
    status: string;
    excusedAt?: Date | null;
    reason?: string | null;
    tutor: { englishName: string };
  }[];
};
