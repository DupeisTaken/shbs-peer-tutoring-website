import { expect, it } from "vitest";
import { authConfig } from "./config";
import { sessionIdentity } from "~/lib/session-identity";

it("exposes only token-owned access generations, ignoring supplied session updates", () => {
  // Auth.js declares the combined database/JWT callback intersection, although
  // this application uses only JWT sessions. Exercise that actual callback.
  const input = {
    session: {
      user: { id: "reader" }, expires: "2099-01-01", role: "TUTOR", tutorId: "tutor",
      sessionVersion: 900, historyAccessRevision: 900,
      suspended: true, canTranslate: true,
    },
    token: {
      sub: "reader", role: "TUTOR", tutorId: "tutor",
      sessionVersion: 8, historyAccessRevision: 3,
    },
    newSession: { sessionVersion: 900, historyAccessRevision: 900, suspended: true }, trigger: "update",
  } as Parameters<typeof authConfig.callbacks.session>[0];
  const session = authConfig.callbacks.session(input);
  expect(session).toMatchObject({ sessionVersion: 8, historyAccessRevision: 3 });
  expect(session.suspended).toBeUndefined();
  expect(session.canTranslate).toBeUndefined();
  expect(sessionIdentity(session)).toBe(JSON.stringify(["reader", "TUTOR", "tutor", 8, 3]));
});

it("projects token-owned live access-boundary state onto session and reflects every transition in sessionIdentity", () => {
  const baseToken = {
    sub: "reader",
    role: "TUTOR" as const,
    tutorId: "tutor-1",
    sessionVersion: 8,
    historyAccessRevision: 3,
    suspended: false,
    departed: false,
    observerRevoked: false,
    crewStatus: null as string | null,
    canTranslate: false,
    tuteeMember: false,
    mustChangePassword: false,
    emailVerified: true,
  };
  const project = (tokenOverrides: Partial<typeof baseToken> = {}) =>
    authConfig.callbacks.session({
      session: {
        user: { id: "reader" },
        expires: "2099-01-01",
        role: "TUTOR",
        tutorId: "tutor-1",
        // Spoofed client values must be overwritten by token values.
        suspended: true,
        departed: true,
        canTranslate: true,
      },
      token: { ...baseToken, ...tokenOverrides },
      trigger: "update",
    } as Parameters<typeof authConfig.callbacks.session>[0]);

  const baseSession = project();
  expect(baseSession).toMatchObject({
    suspended: false,
    departed: false,
    observerRevoked: false,
    crewStatus: null,
    canTranslate: false,
    tuteeMember: false,
    mustChangePassword: false,
    emailVerified: true,
  });
  const baseId = sessionIdentity(baseSession);

  const transitions: Array<Partial<typeof baseToken>> = [
    { suspended: true },
    { departed: true },
    { observerRevoked: true },
    { crewStatus: "ACTIVE" },
    { canTranslate: true },
    { tuteeMember: true },
    { mustChangePassword: true },
    { emailVerified: false },
  ];
  for (const patch of transitions) {
    expect(sessionIdentity(project(patch))).not.toBe(baseId);
  }
});
