import type { HelpAudience } from "../../../src/lib/help/types";

export type DemoAccountKey =
  | "guest"
  | "student"
  | "studentFrank"
  | "studentWithdrawn"
  | "tutor"
  | "tutorBob"
  | "tutorChair"
  | "tutorEvan"
  | "crew"
  | "observer"
  | "translator"
  | "head";

export type PreCaptureStep =
  | {
      kind: "click";
      selector: string;
      waitFor?: string;
      ifNotSelected?: boolean;
      optional?: boolean;
    }
  | {
      kind: "fill";
      selector: string;
      value: string;
      optional?: boolean;
    }
  | {
      kind: "select";
      selector: string;
      value: string;
      optional?: boolean;
    }
  | {
      kind: "selectFirstOption";
      selector: string;
      ifEnabled?: boolean;
      optional?: boolean;
    }
  | {
      kind: "scrollIntoView";
      selector: string;
      block?: "start" | "center" | "end";
      optional?: boolean;
    }
  | {
      kind: "waitFor";
      selector: string;
      optional?: boolean;
    };

export type CaptureCalloutSpec = {
  selector: string;
  label: { en: string; zh: string };
};

export type StepCaptureOverride = {
  route?: string;
  accountKey?: DemoAccountKey;
  /** `null` explicitly requests the full 1280x800 viewport without falling back to `main`. */
  cropSelector?: string | null;
  readySelector?: string;
  preCapture?: PreCaptureStep[];
  callouts?: CaptureCalloutSpec[];
};

export const DEMO_ACCOUNTS: Record<
  Exclude<DemoAccountKey, "guest">,
  { identifier: string; password: string; role: string }
> = {
  student: {
    identifier: "emma@example.test",
    password: "Password123!",
    role: "STUDENT",
  },
  studentFrank: {
    identifier: "frank@example.test",
    password: "Password123!",
    role: "STUDENT",
  },
  studentWithdrawn: {
    identifier: "withdrawn@example.test",
    password: "Password123!",
    role: "STUDENT",
  },
  tutor: {
    identifier: "alice@example.edu",
    password: "Password123!",
    role: "TUTOR",
  },
  tutorBob: {
    identifier: "bob@example.edu",
    password: "Password123!",
    role: "TUTOR",
  },
  tutorChair: {
    identifier: "chair@example.test",
    password: "Password123!",
    role: "ADMIN",
  },
  tutorEvan: {
    identifier: "evan@example.edu",
    password: "Password123!",
    role: "TUTOR",
  },
  crew: {
    identifier: "crew@example.edu",
    password: "Password123!",
    role: "CREW",
  },
  observer: {
    identifier: "parent@example.edu",
    password: "Password123!",
    role: "VIEWER",
  },
  translator: {
    identifier: "translator@example.test",
    password: "Password123!",
    role: "TRANSLATOR",
  },
  head: {
    identifier: "admin@example.edu",
    password: "Password123!",
    role: "HEAD",
  },
};

export function accountForAudience(audience: HelpAudience): {
  accountKey: DemoAccountKey;
  role: string;
} {
  switch (audience) {
    case "public":
      return { accountKey: "guest", role: "PUBLIC" };
    case "account":
    case "tutor":
      return { accountKey: "tutor", role: "TUTOR" };
    case "student":
      return { accountKey: "student", role: "STUDENT" };
    case "crew":
      return { accountKey: "crew", role: "CREW" };
    case "observer":
      return { accountKey: "observer", role: "VIEWER" };
    case "translator":
      return { accountKey: "translator", role: "TRANSLATOR" };
    case "staff":
    case "admin":
    case "head":
      return { accountKey: "head", role: "HEAD" };
  }
}
