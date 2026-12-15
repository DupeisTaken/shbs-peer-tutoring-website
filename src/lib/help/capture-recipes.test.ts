import { describe, expect, it } from "vitest";
import {
  ALLOWED_ONBOARDING_FIGURES,
  accountSetupGuideContent,
} from "./account-setup-content";
import { helpArticles } from "./catalogue";
import { validatePublishedCaptureRoute } from "./capture-route";
import {
  DEMO_ACCOUNTS,
  accountForAudience,
  buildCaptureRecipes,
} from "../../../scripts/capture-help-screenshots";

describe("help screenshot capture recipes", () => {
  it("assigns unique canonical step IDs across every authored screenshot step", () => {
    const recipes = buildCaptureRecipes();
    const expectedIds = helpArticles.flatMap((article) =>
      article.steps.flatMap((step, index) =>
        step.screenshot ? [`${article.slug}-step-${index + 1}`] : [],
      ),
    );
    expect(recipes.map((recipe) => recipe.id)).toEqual(expectedIds);
    expect(new Set(recipes.map((recipe) => recipe.id)).size).toBe(
      recipes.length,
    );

    const coveredSlugs = new Set(recipes.map((recipe) => recipe.guideSlug));
    for (const article of helpArticles) {
      expect(coveredSlugs.has(article.slug), article.slug).toBe(true);
    }
  });

  it("uses valid published routes, role-appropriate demo accounts and non-public isolation", () => {
    const recipes = buildCaptureRecipes();
    for (const recipe of recipes) {
      expect(() => validatePublishedCaptureRoute(recipe.route)).not.toThrow();
      const article = helpArticles.find((item) => item.slug === recipe.guideSlug);
      expect(article, recipe.id).toBeDefined();
      if (article?.audience === "public") {
        expect(recipe.accountKey, recipe.id).toBe("guest");
        expect(recipe.role, recipe.id).toBe("PUBLIC");
      } else {
        expect(recipe.accountKey, recipe.id).not.toBe("guest");
        expect(
          DEMO_ACCOUNTS[recipe.accountKey as keyof typeof DEMO_ACCOUNTS],
          recipe.id,
        ).toBeDefined();
      }
    }
  });

  it("maps student, observer, translator, crew and tutor audiences to distinct demo roles", () => {
    expect(accountForAudience("public")).toEqual({
      accountKey: "guest",
      role: "PUBLIC",
    });
    expect(accountForAudience("student")).toEqual({
      accountKey: "student",
      role: "STUDENT",
    });
    expect(accountForAudience("observer")).toEqual({
      accountKey: "observer",
      role: "VIEWER",
    });
    expect(accountForAudience("translator")).toEqual({
      accountKey: "translator",
      role: "TRANSLATOR",
    });
    expect(accountForAudience("crew")).toEqual({
      accountKey: "crew",
      role: "CREW",
    });
    expect(accountForAudience("tutor")).toEqual({
      accountKey: "tutor",
      role: "TUTOR",
    });
    expect(accountForAudience("staff")).toEqual({
      accountKey: "head",
      role: "HEAD",
    });
  });

  it("routes multi-screenshot secondary steps to their distinct surfaces", () => {
    const byId = new Map(
      buildCaptureRecipes().map((recipe) => [recipe.id, recipe]),
    );
    expect(byId.get("use-help-catalogue-step-2")?.route).toBe(
      "/help/use-help-catalogue",
    );
    expect(byId.get("request-tutoring-step-3")?.route).toBe(
      "/register-account",
    );
    expect(byId.get("sign-in-recover-step-3")?.route).toBe("/forgot-password");
    expect(byId.get("account-security-step-2")?.route).toBe(
      "/my-account#account-twofactor",
    );
    expect(byId.get("tutee-workspace-step-2")?.route).toBe(
      "/student?view=schedule",
    );
    expect(byId.get("tutee-feedback-appeals-step-3")?.route).toBe(
      "/student?view=support",
    );
    expect(byId.get("choose-registration-step-1")?.route).toBe("/");
    expect(byId.get("tutor-membership-hours-step-4")?.route).toBe(
      "/dashboard#tutor-history",
    );
    expect(byId.get("start-tutoring-step-2")?.route).toBe(
      "/dashboard#chair-interviews",
    );
    expect(byId.get("start-tutoring-step-2")?.accountKey).toBe("tutor");
    expect(byId.get("start-tutoring-step-2")?.role).toBe("TUTOR");
    expect(byId.get("tutor-interviews-step-1")?.route).toBe(
      "/dashboard#chair-interviews",
    );
    expect(byId.get("tutor-interviews-step-1")?.accountKey).toBe("tutor");
    expect(byId.get("tutor-interviews-step-1")?.role).toBe("TUTOR");
    expect(byId.get("tutor-interviews-step-2")?.route).toBe(
      "/dashboard#sessions",
    );
    expect(byId.get("tutor-interviews-step-2")?.accountKey).toBe("tutor");
    expect(byId.get("tutor-interviews-step-2")?.role).toBe("TUTOR");
    expect(byId.get("tutor-interviews-step-3")?.route).toBe(
      "/dashboard#chair-interviews",
    );
    expect(byId.get("tutor-interviews-step-3")?.accountKey).toBe("tutorChair");
    expect(byId.get("tutor-interviews-step-3")?.role).toBe("ADMIN");
  });

  it("restricts public account-setup handbook figures to non-staff synthetic captures", () => {
    const byId = new Map(
      buildCaptureRecipes().map((recipe) => [recipe.id, recipe]),
    );
    for (const figureId of ALLOWED_ONBOARDING_FIGURES) {
      const recipe = byId.get(figureId);
      expect(recipe, figureId).toBeDefined();
      expect(["PUBLIC", "TUTOR"]).toContain(recipe?.role);
    }
    const referencedFigures = [
      ...accountSetupGuideContent.section1.blocks.map(
        (block) => block.figureId,
      ),
      ...accountSetupGuideContent.section2.onboardingSteps.map(
        (step) => step.figureId,
      ),
      accountSetupGuideContent.section2.controlsFigureId,
      ...accountSetupGuideContent.section2.dailyBlocks.map(
        (block) => block.figureId,
      ),
      accountSetupGuideContent.section2.hoursSection.figureId,
    ].filter((id): id is string => Boolean(id));
    expect(referencedFigures.length).toBeGreaterThan(0);
    for (const figureId of referencedFigures) {
      expect(ALLOWED_ONBOARDING_FIGURES.has(figureId), figureId).toBe(true);
    }
  });

  it("allows zero-callout recipes while validating selectors and bilingual labels of present callouts", () => {
    for (const recipe of buildCaptureRecipes()) {
      if (recipe.callouts === undefined) continue;
      expect(Array.isArray(recipe.callouts), recipe.id).toBe(true);
      expect(recipe.callouts.length, recipe.id).toBeLessThanOrEqual(12);
      for (const [index, callout] of recipe.callouts.entries()) {
        const context = `${recipe.id}.callouts[${index}]`;
        expect(typeof callout.selector, context).toBe("string");
        expect(callout.selector.trim().length, context).toBeGreaterThan(0);
        expect(typeof callout.label.en, `${context}.label.en`).toBe("string");
        expect(
          callout.label.en.trim().length,
          `${context}.label.en`,
        ).toBeGreaterThan(0);
        expect(typeof callout.label.zh, `${context}.label.zh`).toBe("string");
        expect(
          callout.label.zh.trim().length,
          `${context}.label.zh`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
