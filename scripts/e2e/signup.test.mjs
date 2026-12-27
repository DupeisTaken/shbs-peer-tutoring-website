import assert from "node:assert/strict";
import {
  assertNoHorizontalOverflow,
  attachPageMonitors,
  captureFailureArtifacts,
} from "./browser.mjs";

/**
 * Scenarios 3 & 4 (#1499, #1507, #1512): Public tutee & tutor signup dynamic state,
 * validation boundaries, duplicate-choice reset, AP qualification cleanup, and
 * EN/ZH desktop (1440px) + mobile (390px) overflow checks.
 */
export async function runPublicSignupScenarios({
  browser,
  baseUrl,
  db,
  runId,
}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const pages = [];
  const syntheticEmail = `e2e-tutee-${runId}@example.invalid`;
  try {
    // --- Scenario 3: Tutee signup subject & two-slot validation (#1499, #1507) ---
    const tuteePage = await context.newPage();
    pages.push(tuteePage);
    const tuteeMon = attachPageMonitors(tuteePage);

    let signupMutationsFired = 0;
    tuteePage.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("tutee.submitSurvey")) {
        signupMutationsFired += 1;
      }
    });

    await tuteePage.goto(`${baseUrl}/tutee-signup`, {
      waitUntil: "domcontentloaded",
    });

    const subjectSelects = tuteePage.locator("#tutee-signup-subjects select");
    await subjectSelects.first().waitFor();
    assert.ok(
      (await subjectSelects.count()) >= 2,
      "Expected both first and second subject selects on /tutee-signup.",
    );
    const firstSelect = subjectSelects.nth(0);
    const secondSelect = subjectSelects.nth(1);

    // Complete ALL other required identity & agreement fields BEFORE testing the
    // 2-slot gate so the ONLY missing requirement is the 2nd availability slot.
    const identitySection = tuteePage.locator("#tutee-signup-identity");
    const firstNameInput = identitySection.getByLabel(/first name/i).first();
    const lastNameInput = identitySection.getByLabel(/last name/i).first();
    await firstNameInput.waitFor();
    await firstNameInput.fill("Casey");
    await lastNameInput.fill("Student");

    const gradeSelect = identitySection.locator("select").first();
    if ((await gradeSelect.count()) > 0) {
      const gradeOpts = await gradeSelect
        .locator("option")
        .evaluateAll((opts) => opts.map((o) => o.value).filter(Boolean));
      assert.ok(
        gradeOpts.length > 0,
        "Expected offered grades on /tutee-signup.",
      );
      await gradeSelect.selectOption(gradeOpts[0]);
    }

    const emailInput = identitySection.locator('input[type="email"]').first();
    await emailInput.waitFor();
    await emailInput.fill(syntheticEmail);

    // Complete any required phone / preferred contact inputs if configured required.
    const requiredIdentityInputs = identitySection.locator("input[required]");
    const reqCount = await requiredIdentityInputs.count();
    for (let i = 0; i < reqCount; i += 1) {
      const input = requiredIdentityInputs.nth(i);
      if ((await input.inputValue()).trim() === "") {
        const type = (await input.getAttribute("type")) ?? "text";
        await input.fill(type === "tel" ? "555-0100" : "Email");
      }
    }

    // Complete policy agreement (read modal if checkbox is read-gated) & signature.
    const agreementSection = tuteePage.locator("#tutee-signup-agreement");
    const agreementCheckbox = agreementSection
      .locator('input[type="checkbox"]')
      .first();
    await agreementCheckbox.waitFor();
    if (await agreementCheckbox.isDisabled()) {
      const policyTrigger = agreementSection.locator("button").first();
      await policyTrigger.click();
      const policyDialog = tuteePage.locator("dialog:modal");
      await policyDialog.waitFor({ timeout: 10_000 });
      const scrollRegion = policyDialog.locator('[role="region"]').first();
      await scrollRegion.waitFor();
      await scrollRegion.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      const doneBtn = policyDialog
        .getByRole("button", { name: /I've read this|^Done$|我已阅读|完成/i })
        .first();
      await doneBtn.waitFor({ timeout: 10_000 });
      await doneBtn.click();
      await policyDialog.waitFor({ state: "detached", timeout: 10_000 });
    }
    await agreementCheckbox.check();
    assert.equal(await agreementCheckbox.isChecked(), true);

    const signatureInput = agreementSection
      .locator('input:not([type="checkbox"])')
      .first();
    if ((await signatureInput.count()) > 0) {
      await signatureInput.fill("Casey Student");
    }

    const options = await firstSelect
      .locator("option")
      .evaluateAll((opts) =>
        opts
          .map((o) => ({ value: o.value, label: (o.textContent ?? "").trim() }))
          .filter((o) => o.value),
      );
    assert.ok(
      options.length >= 2,
      `Expected >=2 public signup subjects, got ${options.length}.`,
    );

    // Select first & second distinct subjects, plus ONLY ONE availability slot.
    await firstSelect.selectOption(options[0].value);
    await secondSelect.selectOption(options[1].value);

    const slotLabels = tuteePage.locator("#tutee-signup-availability label");
    const slotCount = await slotLabels.count();
    assert.ok(
      slotCount >= 2,
      `Expected >=2 availability slots, got ${slotCount}.`,
    );

    await slotLabels.nth(0).click();
    assert.equal(
      await slotLabels.nth(0).locator('input[type="checkbox"]').isChecked(),
      true,
    );

    // Attempt submission -> ONLY the 2-slot availability gate is unsatisfied;
    // form must show #signup-availability-error and fire 0 tutee.submitSurvey mutations.
    await tuteePage.locator('button[type="submit"]').first().click();
    await tuteePage.locator("#signup-availability-error").waitFor();
    assert.equal(
      signupMutationsFired,
      0,
      "2-slot availability gate alone must block tutee.submitSurvey.",
    );

    // Select a 2nd distinct slot -> availability error clears.
    await slotLabels.nth(1).click();
    assert.equal(
      await tuteePage.locator("#signup-availability-error").count(),
      0,
      "Selecting a second distinct slot must clear #signup-availability-error.",
    );

    // Switch 1st subject to match 2nd subject -> duplicate 2nd subject must reset to "".
    await firstSelect.selectOption(options[1].value);
    assert.equal(
      await secondSelect.inputValue(),
      "",
      "Switching 1st choice to 2nd choice must reset duplicate 2nd choice.",
    );
    // Switch 1st subject BACK to options[0] -> options[1] reappears in 2nd select
    // options, yet the cleared 2nd selection must remain "" (no stale draft resurrection).
    await firstSelect.selectOption(options[0].value);
    const restoredSecondValues = await secondSelect
      .locator("option")
      .evaluateAll((opts) => opts.map((o) => o.value));
    assert.ok(
      restoredSecondValues.includes(options[1].value),
      "Switching 1st choice back must make options[1] selectable in 2nd choice again.",
    );
    assert.equal(
      await secondSelect.inputValue(),
      "",
      "Cleared 2nd subject must stay empty after switching 1st choice back (no stale draft).",
    );

    // Valid submission control: restore 2nd subject and submit -> client-side
    // validation MUST pass and dispatch `tutee.submitSurvey` exactly once.
    // Because outbound SMTP is intentionally disabled in E2E isolation, the
    // server fails closed with "Email delivery is unavailable", proving BOTH
    // that the 2-slot gate alone blocked the prior attempt AND that E2E mail
    // isolation prevents synthetic outbound email.
    await secondSelect.selectOption(options[1].value);
    const disposeExpectedMailUnavailable = tuteeMon.allowExpectedConsoleError(
      (text) =>
        text.includes("tutee.submitSurvey") &&
        (text.includes("Email delivery is unavailable") ||
          text.includes("code: PRECONDITION_FAILED")),
      { maxMatches: 1 },
    );
    const [submitResp] = await Promise.all([
      tuteePage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("tutee.submitSurvey"),
      ),
      tuteePage.locator('button[type="submit"]').first().click(),
    ]);
    assert.ok(
      submitResp.status() === 200 || submitResp.status() === 412,
      `Expected valid tutee.submitSurvey control to reach server (HTTP 200 streamed or 412), got ${submitResp.status()}.`,
    );
    await tuteePage
      .locator('[role="alert"]')
      .filter({ hasText: /Email delivery is unavailable/i })
      .first()
      .waitFor({ timeout: 10_000 });
    disposeExpectedMailUnavailable();
    assert.equal(
      signupMutationsFired,
      1,
      "Valid tutee signup control must fire tutee.submitSurvey exactly once.",
    );

    // Reload clean page and check desktop & mobile overflow in EN and ZH.
    for (const locale of ["en", "zh"]) {
      await context.addCookies([
        {
          name: "NEXT_LOCALE",
          value: locale,
          domain: new URL(baseUrl).hostname,
          path: "/",
        },
      ]);
      for (const vp of [
        { width: 1440, height: 900, tag: "desktop" },
        { width: 390, height: 844, tag: "mobile" },
      ]) {
        await tuteePage.setViewportSize({ width: vp.width, height: vp.height });
        await tuteePage.goto(`${baseUrl}/tutee-signup`, {
          waitUntil: "domcontentloaded",
        });
        await tuteePage.locator("#tutee-signup-subjects").waitFor();
        await assertNoHorizontalOverflow(
          tuteePage,
          `tutee-signup-${locale}-${vp.tag}`,
        );
      }
    }

    // --- Scenario 4: Tutor signup AP qualification reset (#1512) ---
    await context.addCookies([
      {
        name: "NEXT_LOCALE",
        value: "en",
        domain: new URL(baseUrl).hostname,
        path: "/",
      },
    ]);
    const tutorPage = await context.newPage();
    pages.push(tutorPage);
    const tutorMon = attachPageMonitors(tutorPage);
    await tutorPage.setViewportSize({ width: 1440, height: 900 });
    await tutorPage.goto(`${baseUrl}/tutor-signup`, {
      waitUntil: "domcontentloaded",
    });

    const tutorSubjectSelects = tutorPage.locator(
      "#tutor-signup-subjects select",
    );
    await tutorSubjectSelects.first().waitFor();
    const row0Select = tutorSubjectSelects.first();
    const tutorOptions = await row0Select
      .locator("option")
      .evaluateAll((opts) =>
        opts
          .map((o) => ({ value: o.value, label: (o.textContent ?? "").trim() }))
          .filter((o) => o.value),
      );
    const apOption = tutorOptions.find((o) => /\bAP\b/i.test(o.label));
    const nonApOption = tutorOptions.find((o) => !/\bAP\b/i.test(o.label));
    assert.ok(
      apOption && nonApOption,
      "Expected both AP and non-AP subjects in tutor signup.",
    );

    // Select AP subject on row 0 and locate its card container (<fieldset> since PR #1541).
    await row0Select.selectOption(apOption.value);
    await tutorPage.locator("#tutor-subject-0").waitFor();
    const row0Card = tutorPage
      .locator("#tutor-subject-0")
      .locator("xpath=ancestor::fieldset[1]");

    // Explicitly exercise `taken` + `grade` and `hasApScore` + `apScore`.
    const takenControl = row0Card.getByLabel(/I've taken this class/i).first();
    const apScoreToggle = row0Card.getByLabel(/I have an AP score/i).first();
    await takenControl.waitFor();
    await apScoreToggle.waitFor();

    const setBoolControl = async (locator) => {
      const tag = await locator.evaluate((el) => el.tagName.toLowerCase());
      if (tag === "select") await locator.selectOption("true");
      else await locator.check();
    };
    const isBoolControlCleared = async (locator) => {
      const tag = await locator.evaluate((el) => el.tagName.toLowerCase());
      if (tag === "select") return (await locator.inputValue()) === "";
      return !(await locator.isChecked());
    };

    await setBoolControl(takenControl);
    await setBoolControl(apScoreToggle);

    // Populate actual Grade Earned and AP Score evidence fields.
    const gradeInput = row0Card.getByRole("textbox", { name: /Grade Earned/i });
    const apScoreInput = row0Card.getByRole("textbox", { name: /^AP Score/i });
    await gradeInput.waitFor();
    await apScoreInput.waitFor();
    await gradeInput.fill("A+");
    await apScoreInput.fill("5");
    assert.equal(await gradeInput.inputValue(), "A+");
    assert.equal(await apScoreInput.inputValue(), "5");

    // Switch row 0 from AP subject to non-AP subject -> AP controls vanish and grade evidence is cleared.
    await row0Select.selectOption(nonApOption.value);
    await tutorPage.locator("#tutor-subject-0").waitFor();
    assert.equal(
      await row0Card.getByLabel(/I have an AP score/i).count(),
      0,
      "Non-AP subject must hide AP score controls.",
    );
    assert.equal(
      await row0Card.getByRole("textbox", { name: /^AP Score/i }).count(),
      0,
      "Non-AP subject must hide AP score input.",
    );
    assert.equal(
      await row0Card.getByRole("textbox", { name: /Grade Earned/i }).count(),
      0,
      "Switching tutor subject must clear `taken` and remove prior Grade input (#1512).",
    );

    // Switch back to AP subject -> cleared AP & grade evidence must NOT resurrect.
    await row0Select.selectOption(apOption.value);
    const restoredApToggle = row0Card.getByLabel(/I have an AP score/i).first();
    const restoredTaken = row0Card.getByLabel(/I've taken this class/i).first();
    await restoredApToggle.waitFor();
    assert.equal(
      await isBoolControlCleared(restoredApToggle),
      true,
      "Switching back to AP subject must keep AP score toggle cleared.",
    );
    assert.equal(
      await isBoolControlCleared(restoredTaken),
      true,
      "Switching back to AP subject must keep taken toggle cleared.",
    );
    assert.equal(
      await row0Card.getByRole("textbox", { name: /Grade Earned/i }).count(),
      0,
      "Switching back to AP subject must not resurrect Grade input.",
    );
    assert.equal(
      await row0Card.getByRole("textbox", { name: /^AP Score/i }).count(),
      0,
      "Switching back to AP subject must not resurrect AP Score input.",
    );

    // Re-enabling toggles on the restored AP subject must show blank inputs, never stale "A+" or "5".
    await setBoolControl(restoredTaken);
    await setBoolControl(restoredApToggle);
    const reopenedGrade = row0Card.getByRole("textbox", {
      name: /Grade Earned/i,
    });
    const reopenedApScore = row0Card.getByRole("textbox", {
      name: /^AP Score/i,
    });
    await reopenedGrade.waitFor();
    await reopenedApScore.waitFor();
    assert.equal(
      await reopenedGrade.inputValue(),
      "",
      "Re-opening Grade Earned after subject switch must not resurrect 'A+'.",
    );
    assert.equal(
      await reopenedApScore.inputValue(),
      "",
      "Re-opening AP Score after subject switch must not resurrect '5'.",
    );

    await assertNoHorizontalOverflow(tutorPage, "tutor-signup-en-desktop");
    tuteeMon.assertClean("signup-tutee");
    tutorMon.assertClean("signup-tutor");
    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "public-signup-state-and-overflow",
    );
    throw error;
  } finally {
    await context.close();
  }
}
