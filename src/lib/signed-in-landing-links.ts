import { portalAccess } from "~/lib/portal-access";
import { shortSignupHref } from "~/lib/public-signup-links";
import { translationAccess } from "~/lib/translation-access";

export type SignedInLandingAccount = {
  role: string;
  suspendedAt?: Date | null;
  mergedIntoId?: string | null;
  recoveryVoidedAt?: Date | null;
  studentId?: string | null;
  tuteeMember?: boolean;
  crewStatus?: string | null;
  tutorId?: string | null;
  tutorAccessRevoked?: boolean;
  canTranslate?: boolean;
  schoolDeparture?: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
  tutor?: { status: string } | null;
};

export type SignedInLandingLinkLabels = {
  enterTutor: string;
  enterTutee: string;
  enterCrew: string;
  enterAdmin: string;
  enterOverview: string;
  enterTranslations: string;
};

export type SignedInLinkTarget = {
  href: string;
  label: string;
};

/**
 * Serializable replacement map keyed by canonical short public paths
 * (`/tutee`, `/tutor`, `/crew`, `/viewer`, `/signin`).
 */
export type SignedInLinkMap = {
  byPath: Partial<Record<string, SignedInLinkTarget>>;
  /**
   * True when the signed-in account has a confirmed school departure (`portalAccess.departed`).
   * Used by `resolveLandingHeroCtas` to omit public participation signup CTAs that the server
   * rejects with `403 FORBIDDEN` (`requireSchoolParticipation`).
   */
  departed?: boolean;
  /**
   * True when the signed-in account is a read-only `VIEWER` observer.
   * Used by `resolveLandingHeroCtas` to hide the three participation join portals
   * (`/tutee`, `/tutor`, `/crew`) in the hero so Viewers see only their Program Overview entry.
   */
  viewer?: boolean;
  /**
   * Optional Translations workspace link populated when the account has explicit translator
   * assignment (`translationAccess(account).edit`), so multi-role Translators can also reach
   * `/localization` from the hero action row.
   */
  translations?: SignedInLinkTarget;
};

const KNOWN_LANDING_ROLES = [
  "HEAD",
  "ADMIN",
  "COORDINATOR",
  "VIEWER",
  "TUTOR",
  "CREW",
  "STUDENT",
];

/**
 * Server-authoritative resolver that maps public signup/join links on Program Home
 * and published custom pages to direct workspace entry links whenever the signed-in
 * account already holds that role/capability.
 *
 * Security & role-preservation invariants:
 * - Never grants or suggests a workspace the account is not authorized to enter.
 * - Pure tutors/staff who are not yet tutee members keep the `/tutee` signup link so
 *   they can still request tutoring; accounts with tutee membership, student linkage,
 *   or departed-student history receive "Enter Tutee Page" -> `/student`.
 * - Invitation redemption (`/register`) is intentionally left unchanged because
 *   signed-in users use it to add new access to an existing account.
 */
export function resolveSignedInLandingLinks({
  account,
  crewEnabled,
  labels,
}: {
  account: SignedInLandingAccount | null | undefined;
  crewEnabled: boolean;
  labels: SignedInLandingLinkLabels;
}): SignedInLinkMap {
  if (
    !account ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    !KNOWN_LANDING_ROLES.includes(account.role)
  ) {
    return { byPath: {} };
  }

  const access = portalAccess(account);
  const elevatedOrViewer = ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"].includes(
    account.role,
  );
  const canTutor =
    !account.tutorAccessRevoked &&
    !!(account.tutor ?? account.tutorId) &&
    (!elevatedOrViewer || account.tutor?.status !== "ARCHIVED");
  const hasTutee =
    account.role !== "VIEWER" &&
    (Boolean(account.tuteeMember) ||
      Boolean(account.studentId) ||
      access.departed);
  const canCrew =
    crewEnabled &&
    access.canParticipate &&
    (account.crewStatus === "ACTIVE" || account.crewStatus === "OPTED_OUT");
  const translationRights = translationAccess(account);
  const canTranslate = translationRights.enter;

  const byPath: Partial<Record<string, SignedInLinkTarget>> = {};

  if (canTutor) {
    byPath["/tutor"] = { href: "/dashboard", label: labels.enterTutor };
  }
  if (hasTutee) {
    byPath["/tutee"] = { href: "/student", label: labels.enterTutee };
  }
  if (canCrew) {
    byPath["/crew"] = { href: "/patrol", label: labels.enterCrew };
  }
  if (access.canReadManagement) {
    byPath["/viewer"] = {
      href: "/admin",
      label: access.managementReadOnly
        ? labels.enterOverview
        : labels.enterAdmin,
    };
  }

  // Replace generic `/signin` CTAs with the signed-in user's primary workspace.
  const primary: SignedInLinkTarget | null = access.canReadManagement
    ? {
        href: "/admin",
        label: access.managementReadOnly
          ? labels.enterOverview
          : labels.enterAdmin,
      }
    : canTutor
      ? { href: "/dashboard", label: labels.enterTutor }
      : hasTutee
        ? { href: "/student", label: labels.enterTutee }
        : canCrew
          ? { href: "/patrol", label: labels.enterCrew }
          : canTranslate
            ? { href: "/localization", label: labels.enterTranslations }
            : null;
  if (primary) {
    byPath["/signin"] = primary;
  }

  const map: SignedInLinkMap = { byPath };
  if (access.departed) {
    map.departed = true;
  }
  if (account.role === "VIEWER") {
    map.viewer = true;
  }
  if (translationRights.edit) {
    map.translations = {
      href: "/localization",
      label: labels.enterTranslations,
    };
  }
  return map;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Normalizes an internal relative path for lookup and signed-in safety checks.
 * Rejects external URLs, protocol-relative (`//`, `/\`) paths, and ASCII control characters.
 */
function normalizeInternalPath(href: string): string | null {
  if (!/^\/(?![/\\])/.test(href) || CONTROL_CHAR_RE.test(href)) return null;
  const split = href.search(/[?#]/);
  const rawPath = split < 0 ? href : href.slice(0, split);
  const trimmed = rawPath.replace(/\/+$/, "") || "/";
  return shortSignupHref(trimmed.toLowerCase());
}

/** Resolve a localized replacement for a public link href when the signed-in account already holds the role. */
export function resolveSignedInLink(
  href: string,
  map?: SignedInLinkMap | null,
): SignedInLinkTarget | null {
  if (!map) return null;
  const path = normalizeInternalPath(href);
  if (!path || !Object.hasOwn(map.byPath, path)) return null;
  return map.byPath[path] ?? null;
}

/** Standard localized label bundle from next-intl's root translator. */
export function signedInLandingLinkLabels(
  t: (key: string) => string,
): SignedInLandingLinkLabels {
  return {
    enterTutor: t("components.userMenu.enterTutor"),
    enterTutee: t("components.userMenu.enterTutee"),
    enterCrew: t("components.userMenu.enterCrew"),
    enterAdmin: t("components.userMenu.enterAdmin"),
    enterOverview: t("components.userMenu.enterOverview"),
    enterTranslations: t("components.userMenu.enterTranslations"),
  };
}

export type LandingHeroActionKind = "workspace" | "join" | "signin" | "viewer";

export type LandingHeroAction = {
  href: string;
  label: string;
  /** Optional concise audience subtitle (e.g. `landing.viewerSignupHelp` for `/viewer`). */
  description?: string;
  /** Visual hierarchy: `"primary"` renders `.btn-primary` + arrow; `"secondary"` renders `.btn-secondary`. */
  tone: "primary" | "secondary";
  /** Semantic category distinguishing workspace jumps from public signup/auth links. */
  kind: LandingHeroActionKind;
};

export type LandingHeroLabels = {
  /** Respects HomeContent override: `text("ctaPrimary")` */
  requestTutor: string;
  /** Respects HomeContent override: `text("ctaSecondary")` */
  becomeTutor: string;
  /** `t("nav.becomeCrew")` */
  becomeCrew: string;
  /** `t("nav.viewerSignup")` */
  viewerSignup: string;
  /** `t("viewerSignupHelp")` */
  viewerSignupHelp: string;
  /** `t("nav.teamSignin")` */
  signIn: string;
  /** Optional fallback label when a departed account has no populated workspace link. */
  accountHistory?: string;
};

export type LandingHeroCtasResult = {
  /** True iff an active signed-in `SignedInLinkMap` was provided (false for Guest and Preview). */
  isSignedIn: boolean;
  /**
   * Always non-null primary CTA for the hero action row (`btn-primary` + trailing arrow).
   * - Guest / Preview: `Request a Tutor` (`/tutee`, kind `"join"`).
   * - Signed-in with >=1 workspace: primary workspace CTA (kind `"workspace"`).
   * - Bare signed-in (or Crew when `CREW=false`): `Request a Tutor` (`/tutee`, kind `"join"`).
   */
  primary: LandingHeroAction;
  /**
   * Secondary CTAs for the hero action row (`btn-secondary`), strictly unique by `href`
   * against `primary` and each other.
   */
  secondary: LandingHeroAction[];
  /**
   * Guest-only pinned Sign In action (`/signin`). Always `null` when signed in so
   * signed-in visitors never see a guest Sign In loop.
   */
  signInAction: LandingHeroAction | null;
  /**
   * Guest-only Viewer registration action (`/viewer`, gated by `viewerSignupEnabled`).
   * Always `null` when signed in because `ViewerSignupFlow` blocks existing accounts;
   * signed-in Management/Viewer/Departed-Observer accounts receive `/admin` directly
   * in `primary` / `secondary`.
   */
  viewerAction: LandingHeroAction | null;
};

/**
 * Pure hero CTA resolver for Program Home (`/`).
 *
 * Security & UX invariants:
 * - Preserves `resolveSignedInLandingLinks()` untouched for CMS blocks and Markdown links.
 * - Never emits `/signin` or `/viewer` signup when `signedInLinks` is defined (signed in).
 * - Never emits `/crew` or `/patrol` when `crewEnabled === false`.
 * - Deduplicates all returned actions by resolved `href` so single- and multi-role accounts
 *   never see duplicate workspace buttons.
 * - Always surfaces `/admin` (`Enter Admin Area` / `Enter Program Overview`) or `/localization`
 *   when present in `signedInLinks`, even if `viewerSignupEnabled === false`.
 */
export function resolveLandingHeroCtas({
  signedInLinks,
  crewEnabled,
  viewerSignupEnabled,
  labels,
}: {
  signedInLinks?: SignedInLinkMap | null;
  crewEnabled: boolean;
  viewerSignupEnabled: boolean;
  labels: LandingHeroLabels;
}): LandingHeroCtasResult {
  if (!signedInLinks) {
    const primary: LandingHeroAction = {
      href: "/tutee",
      label: labels.requestTutor,
      tone: "primary",
      kind: "join",
    };
    const secondary: LandingHeroAction[] = [
      {
        href: "/tutor",
        label: labels.becomeTutor,
        tone: "secondary",
        kind: "join",
      },
      ...(crewEnabled
        ? [
            {
              href: "/crew",
              label: labels.becomeCrew,
              tone: "secondary" as const,
              kind: "join" as const,
            },
          ]
        : []),
    ];
    return {
      isSignedIn: false,
      primary,
      secondary,
      signInAction: {
        href: "/signin",
        label: labels.signIn,
        tone: "secondary",
        kind: "signin",
      },
      viewerAction: viewerSignupEnabled
        ? {
            href: "/viewer",
            label: labels.viewerSignup,
            description: labels.viewerSignupHelp,
            tone: "primary",
            kind: "viewer",
          }
        : null,
    };
  }

  // Signed-in mode (`signedInLinks` is defined, including `{ byPath: {} }`).
  const seen = new Set<string>();
  const ordered: Omit<LandingHeroAction, "tone">[] = [];

  const isForbiddenWhenSignedIn = (href: string) => {
    const path = normalizeInternalPath(href);
    if (!path) return true;
    return (
      path === "/signin" ||
      path === "/viewer" ||
      (!crewEnabled && (path === "/crew" || path === "/patrol"))
    );
  };

  const allowTarget = (target: SignedInLinkTarget | null) =>
    target && !isForbiddenWhenSignedIn(target.href) ? target : null;

  const pushUnique = (item: Omit<LandingHeroAction, "tone"> | null) => {
    if (!item || seen.has(item.href) || isForbiddenWhenSignedIn(item.href)) {
      return;
    }
    seen.add(item.href);
    ordered.push(item);
  };

  // 1. Authorized workspaces in priority order. Read `/viewer` regardless of
  //    `viewerSignupEnabled` so partial maps omitting `byPath["/signin"]` still surface `/admin`.
  const signinTarget = allowTarget(
    resolveSignedInLink("/signin", signedInLinks),
  );
  const viewerTarget = allowTarget(
    resolveSignedInLink("/viewer", signedInLinks),
  );
  const tutorTarget = allowTarget(resolveSignedInLink("/tutor", signedInLinks));
  const tuteeTarget = allowTarget(resolveSignedInLink("/tutee", signedInLinks));
  const crewTarget = crewEnabled
    ? allowTarget(resolveSignedInLink("/crew", signedInLinks))
    : null;
  const translationsTarget = allowTarget(signedInLinks.translations ?? null);

  for (const target of [
    signinTarget,
    viewerTarget,
    tutorTarget,
    tuteeTarget,
    crewTarget,
    translationsTarget,
  ]) {
    if (target) {
      pushUnique({
        href: target.href,
        label: target.label,
        kind: "workspace",
      });
    }
  }

  // 2. Remaining open participation paths the signed-in account does not yet hold.
  //    Departed alumni cannot submit new participation signups (`requireSchoolParticipation`
  //    returns 403), and read-only Viewer accounts should not be shown the three student
  //    participation portals in the hero.
  if (!signedInLinks.departed && !signedInLinks.viewer) {
    if (!tuteeTarget) {
      pushUnique({ href: "/tutee", label: labels.requestTutor, kind: "join" });
    }
    if (!tutorTarget) {
      pushUnique({ href: "/tutor", label: labels.becomeTutor, kind: "join" });
    }
    if (crewEnabled && !crewTarget) {
      pushUnique({ href: "/crew", label: labels.becomeCrew, kind: "join" });
    }
  }

  const primaryBase =
    ordered[0] ??
    (signedInLinks.viewer
      ? {
          href: "/admin",
          label: labels.viewerSignup,
          kind: "workspace" as const,
        }
      : signedInLinks.departed
        ? {
            href: "/history",
            label: labels.accountHistory ?? labels.signIn,
            kind: "workspace" as const,
          }
        : {
            href: "/tutee",
            label: labels.requestTutor,
            kind: "join" as const,
          });
  const rest = ordered.slice(1);
  return {
    isSignedIn: true,
    primary: { ...primaryBase, tone: "primary" },
    secondary: rest.map((item) => ({ ...item, tone: "secondary" })),
    signInAction: null,
    viewerAction: null,
  };
}
