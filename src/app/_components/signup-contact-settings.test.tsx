// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import {
  DEFAULT_TUTEE_CONTACT_METHODS,
  type TuteeContactConfig,
} from "~/lib/signup-contact-config";
import { SignupContactSettings } from "./signup-contact-settings";

type MutationOptions = {
  onSuccess?: (result: { ok: boolean; contactConfig: TuteeContactConfig }) => Promise<void> | void;
  onError?: (error: { message: string; data?: { approvalId?: string | null } }) => void;
};

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
  lastOptions: null as MutationOptions | null,
  invalidateSignupFieldSettings: vi.fn(),
  invalidateTuteeSignupOptions: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    program: {
      setSignupContactOptions: {
        useMutation: (options?: MutationOptions) => {
          mocks.lastOptions = options ?? null;
          return {
            mutate: mocks.mutate,
            isPending: mocks.isPending,
          };
        },
      },
    },
    useUtils: () => ({
      program: {
        signupFieldSettings: {
          invalidate: mocks.invalidateSignupFieldSettings,
        },
      },
      tutee: {
        signupOptions: {
          invalidate: mocks.invalidateTuteeSignupOptions,
        },
      },
    }),
  },
}));

function makeConfig(
  overrides: Partial<TuteeContactConfig> = {},
): TuteeContactConfig {
  return {
    version: 1,
    methods: DEFAULT_TUTEE_CONTACT_METHODS.map((method) => ({ ...method })),
    phoneSample: "",
    contactSample: "",
    ...overrides,
  };
}

function renderSettings(
  props: {
    config?: TuteeContactConfig;
    canEdit?: boolean;
    canApply?: boolean;
    onReload?: () => Promise<TuteeContactConfig>;
  } = {},
  locale: "en" | "zh" = "en",
) {
  const messages = locale === "zh" ? zh : en;
  const config = props.config ?? makeConfig();
  const canEdit = props.canEdit ?? true;
  const canApply = props.canApply ?? true;
  const onReload = props.onReload ?? vi.fn(async () => config);
  const view = render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <SignupContactSettings
        config={config}
        canEdit={canEdit}
        canApply={canApply}
        onReload={onReload}
      />
    </NextIntlClientProvider>,
  );
  return {
    ...view,
    onReload,
    rerenderWith(next: {
      config?: TuteeContactConfig;
      canEdit?: boolean;
      canApply?: boolean;
      onReload?: () => Promise<TuteeContactConfig>;
      locale?: "en" | "zh";
    }) {
      const nextLocale = next.locale ?? locale;
      const nextMessages = nextLocale === "zh" ? zh : en;
      view.rerender(
        <NextIntlClientProvider locale={nextLocale} messages={nextMessages}>
          <SignupContactSettings
            config={next.config ?? config}
            canEdit={next.canEdit ?? canEdit}
            canApply={next.canApply ?? canApply}
            onReload={next.onReload ?? onReload}
          />
        </NextIntlClientProvider>,
      );
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isPending = false;
  mocks.lastOptions = null;
  mocks.invalidateSignupFieldSettings.mockResolvedValue(undefined);
  mocks.invalidateTuteeSignupOptions.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("SignupContactSettings", () => {
  describe("#1272 baseline draft snapshot", () => {
    it("cleanly adopts a newer config.version with changed options when untouched without turning dirty", () => {
      const v1 = makeConfig({
        version: 1,
        phoneSample: "555-0100",
      });
      const v2 = makeConfig({
        version: 2,
        phoneSample: "+86 138-0000-0000",
        contactSample: "WeChat: handle",
        methods: [
          ...DEFAULT_TUTEE_CONTACT_METHODS.map((m) => ({ ...m })),
          { id: "wechat", label: "WeChat", requiresPhone: false, sample: "" },
        ],
      });

      const view = renderSettings({ config: v1 });
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.phoneSampleLabel,
      );
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: en.signupFields.contactOptions.save,
      });

      expect(phoneInput.value).toBe("555-0100");
      expect(saveButton.disabled).toBe(true);
      expect(screen.queryByRole("button", { name: en.signupFields.cancel })).toBeNull();

      view.rerenderWith({ config: v2 });

      expect(phoneInput.value).toBe("+86 138-0000-0000");
      expect(
        screen.getByLabelText<HTMLInputElement>(
          en.signupFields.contactOptions.contactSampleLabel,
        ).value,
      ).toBe("WeChat: handle");
      expect(saveButton.disabled).toBe(true);
      expect(screen.queryByRole("button", { name: en.signupFields.cancel })).toBeNull();

      // A subsequent edit sends the newly adopted expectedVersion (2).
      fireEvent.change(phoneInput, { target: { value: "+86 139-0000-0000" } });
      expect(saveButton.disabled).toBe(false);
      fireEvent.click(saveButton);
      expect(mocks.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedVersion: 2,
          phoneSample: "+86 139-0000-0000",
        }),
      );
    });

    it("preserves local edits and capturedVersion across newer config refetches until saved, cancelled, or reloaded", async () => {
      const v1 = makeConfig({ version: 1, phoneSample: "555-0100" });
      const v2 = makeConfig({ version: 2, phoneSample: "555-0200" });
      const onReload = vi.fn(async () => v2);

      const view = renderSettings({ config: v1, onReload });
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.phoneSampleLabel,
      );
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: en.signupFields.contactOptions.save,
      });

      fireEvent.change(phoneInput, { target: { value: "local-draft" } });
      expect(saveButton.disabled).toBe(false);

      // Background refetch delivers v2 while user has unsaved edits.
      view.rerenderWith({ config: v2, onReload });
      expect(phoneInput.value).toBe("local-draft");

      // Saving still sends capturedVersion (1) so server catches the conflict.
      fireEvent.click(saveButton);
      expect(mocks.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedVersion: 1,
          phoneSample: "local-draft",
        }),
      );

      // Simulate version conflict error, then explicit Reload adopts v2 cleanly.
      act(() => {
        mocks.lastOptions?.onError?.({
          message: "Contact options changed. Reload settings and try again.",
        });
      });
      expect(screen.getByRole("alert").textContent).toContain(
        "Contact options changed. Reload settings and try again.",
      );
      expect(phoneInput.value).toBe("local-draft");

      fireEvent.click(
        screen.getByRole("button", { name: en.signupFields.reload }),
      );
      await waitFor(() => expect(phoneInput.value).toBe("555-0200"));
      expect(saveButton.disabled).toBe(true);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("adopts a waiting newer config.version if the user manually reverts edits back to baselineDraft", () => {
      const v1 = makeConfig({ version: 1, phoneSample: "555-0100" });
      const v2 = makeConfig({ version: 2, phoneSample: "555-0200" });

      const view = renderSettings({ config: v1 });
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.phoneSampleLabel,
      );

      fireEvent.change(phoneInput, { target: { value: "temporary-edit" } });
      view.rerenderWith({ config: v2 });
      expect(phoneInput.value).toBe("temporary-edit");

      // Manually revert back to v1's baseline value -> cleanly adopts waiting v2.
      fireEvent.change(phoneInput, { target: { value: "555-0100" } });
      expect(phoneInput.value).toBe("555-0200");
      expect(
        screen.getByRole<HTMLButtonElement>("button", {
          name: en.signupFields.contactOptions.save,
        }).disabled,
      ).toBe(true);
    });

    it("updates baseline on save success and does not downgrade to a stale parent config prop before refetch completes", async () => {
      const v1 = makeConfig({ version: 1, phoneSample: "555-0100" });
      const v2 = makeConfig({ version: 2, phoneSample: "555-9999" });

      const view = renderSettings({ config: v1 });
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.phoneSampleLabel,
      );
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: en.signupFields.contactOptions.save,
      });

      fireEvent.change(phoneInput, { target: { value: "555-9999" } });
      fireEvent.click(saveButton);

      await act(async () => {
        await mocks.lastOptions?.onSuccess?.({ ok: true, contactConfig: v2 });
      });

      // Parent config prop is still v1 until invalidation refetch finishes:
      // component must stay clean on v2 instead of downgrading to v1.
      expect(saveButton.disabled).toBe(true);
      expect(phoneInput.value).toBe("555-9999");

      // Even if user edits and cancels before parent prop updates from v1,
      // cancel reverts to the saved v2 baseline rather than stale v1.
      fireEvent.change(phoneInput, { target: { value: "discard-me" } });
      fireEvent.click(
        screen.getByRole("button", { name: en.signupFields.cancel }),
      );
      expect(phoneInput.value).toBe("555-9999");
      expect(saveButton.disabled).toBe(true);

      // Once parent refreshes to v2 and later v3 arrives, v3 is adopted cleanly.
      view.rerenderWith({ config: v2 });
      expect(phoneInput.value).toBe("555-9999");
      const v3 = makeConfig({ version: 3, phoneSample: "555-0300" });
      view.rerenderWith({ config: v3 });
      expect(phoneInput.value).toBe("555-0300");
      expect(saveButton.disabled).toBe(true);
    });

    it("adopts newer waiting config on Cancel", () => {
      const v1 = makeConfig({ version: 1, phoneSample: "555-0100" });
      const v2 = makeConfig({ version: 2, phoneSample: "555-0200" });

      const view = renderSettings({ config: v1 });
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.phoneSampleLabel,
      );
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: en.signupFields.contactOptions.save,
      });

      fireEvent.change(phoneInput, { target: { value: "unsaved" } });
      view.rerenderWith({ config: v2 });
      expect(phoneInput.value).toBe("unsaved");

      fireEvent.click(
        screen.getByRole("button", { name: en.signupFields.cancel }),
      );
      expect(phoneInput.value).toBe("555-0200");
      expect(saveButton.disabled).toBe(true);

      // Further edits submit against adopted version 2.
      fireEvent.change(phoneInput, { target: { value: "555-0250" } });
      fireEvent.click(saveButton);
      expect(mocks.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ expectedVersion: 2, phoneSample: "555-0250" }),
      );
    });
  });

  describe("#1299 enabled-submit validation pattern", () => {
    it("renders newly added custom method neutrally, validates on submit with FieldError + focus, and saves once filled", () => {
      renderSettings();
      const addButton = screen.getByRole("button", {
        name: en.signupFields.contactOptions.addMethod,
      });
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: en.signupFields.contactOptions.save,
      });

      fireEvent.click(addButton);

      const labelInputs = screen.getAllByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.methodLabel,
      );
      const customInput = labelInputs[labelInputs.length - 1]!;

      // Newly added input is neutral and Save stays enabled.
      expect(customInput.getAttribute("aria-invalid")).toBeNull();
      expect(customInput.getAttribute("aria-describedby")).toBeNull();
      expect(screen.queryByText(en.formValidation.enterName)).toBeNull();
      expect(saveButton.disabled).toBe(false);

      // Clicking Save with blank label shows FieldError outside <label>, sets aria-invalid, focuses input, and blocks mutation.
      fireEvent.click(saveButton);

      expect(mocks.mutate).not.toHaveBeenCalled();
      expect(customInput.getAttribute("aria-invalid")).toBe("true");
      const errorId = customInput.getAttribute("aria-describedby");
      expect(errorId).toBeTruthy();
      const errorEl = document.getElementById(errorId!);
      expect(errorEl?.textContent).toBe(en.formValidation.enterName);
      expect(customInput.closest("label")?.contains(errorEl)).toBe(false);
      expect(document.activeElement).toBe(customInput);

      // Filling the label clears the error and allows Save.
      fireEvent.change(customInput, { target: { value: "  Discord  " } });
      expect(customInput.getAttribute("aria-invalid")).toBeNull();
      expect(customInput.getAttribute("aria-describedby")).toBeNull();
      expect(screen.queryByText(en.formValidation.enterName)).toBeNull();

      fireEvent.click(saveButton);
      expect(mocks.mutate).toHaveBeenCalledTimes(1);
      const submitted = mocks.mutate.mock.calls[0]?.[0] as {
        methods: Array<{ id: string; label: string }>;
      };
      expect(submitted.methods).toContainEqual(
        expect.objectContaining({
          id: "custom",
          label: "Discord",
        }),
      );
    });

    it("keeps a brand-new method neutral after a prior failed submit attempt and focuses the first remaining blank method on re-submit", () => {
      renderSettings();
      const addButton = screen.getByRole("button", {
        name: en.signupFields.contactOptions.addMethod,
      });
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: en.signupFields.contactOptions.save,
      });

      // Add first custom method and attempt Save -> first shows error.
      fireEvent.click(addButton);
      fireEvent.click(saveButton);
      let labelInputs = screen.getAllByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.methodLabel,
      );
      const firstCustom = labelInputs[labelInputs.length - 1]!;
      expect(firstCustom.getAttribute("aria-invalid")).toBe("true");

      // Add a second custom method -> second must NOT prematurely turn red.
      fireEvent.click(addButton);
      labelInputs = screen.getAllByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.methodLabel,
      );
      const secondCustom = labelInputs[labelInputs.length - 1]!;
      expect(firstCustom.getAttribute("aria-invalid")).toBe("true");
      expect(secondCustom.getAttribute("aria-invalid")).toBeNull();

      // Fill the first custom method, then click Save -> second shows error and receives focus.
      fireEvent.change(firstCustom, { target: { value: "WeChat" } });
      expect(firstCustom.getAttribute("aria-invalid")).toBeNull();
      fireEvent.click(saveButton);
      expect(mocks.mutate).not.toHaveBeenCalled();
      expect(secondCustom.getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(secondCustom);

      // Removing and re-adding a custom method renders the new one neutrally.
      const removeButtons = screen.getAllByRole("button", {
        name: new RegExp(`^${en.signupFields.contactOptions.remove}:`),
      });
      fireEvent.click(removeButtons[removeButtons.length - 1]!);
      fireEvent.click(addButton);
      labelInputs = screen.getAllByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.methodLabel,
      );
      expect(labelInputs[labelInputs.length - 1]!.getAttribute("aria-invalid")).toBeNull();
    });

    it("clears validation state on Cancel", () => {
      renderSettings();
      fireEvent.click(
        screen.getByRole("button", {
          name: en.signupFields.contactOptions.addMethod,
        }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: en.signupFields.contactOptions.save,
        }),
      );
      expect(screen.getByText(en.formValidation.enterName)).toBeTruthy();

      fireEvent.click(
        screen.getByRole("button", { name: en.signupFields.cancel }),
      );
      expect(screen.queryByText(en.formValidation.enterName)).toBeNull();

      // Adding a new method after cancel renders neutrally.
      fireEvent.click(
        screen.getByRole("button", {
          name: en.signupFields.contactOptions.addMethod,
        }),
      );
      const labelInputs = screen.getAllByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.methodLabel,
      );
      expect(labelInputs[labelInputs.length - 1]!.getAttribute("aria-invalid")).toBeNull();
    });

    it("clears validation state when removing a method returns the draft to baselineDraft", () => {
      const configWithCustom = makeConfig({
        version: 1,
        methods: [
          ...DEFAULT_TUTEE_CONTACT_METHODS.map((m) => ({ ...m })),
          { id: "wechat", label: "WeChat", requiresPhone: false, sample: "" },
        ],
      });
      renderSettings({ config: configWithCustom });

      const addButton = screen.getByRole("button", {
        name: en.signupFields.contactOptions.addMethod,
      });
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: en.signupFields.contactOptions.save,
      });

      // Add a blank custom method and trigger a failed Save attempt.
      fireEvent.click(addButton);
      fireEvent.click(saveButton);
      expect(screen.getByText(en.formValidation.enterName)).toBeTruthy();

      // Remove the added custom method so the draft matches baselineDraft again.
      const removeButtons = screen.getAllByRole("button", {
        name: new RegExp(`^${en.signupFields.contactOptions.remove}:`),
      });
      fireEvent.click(removeButtons[removeButtons.length - 1]!);
      expect(saveButton.disabled).toBe(true);
      expect(screen.queryByText(en.formValidation.enterName)).toBeNull();

      // Clearing the existing saved custom method now stays neutral until a new Save attempt.
      const labelInputs = screen.getAllByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.methodLabel,
      );
      const wechatInput = labelInputs[labelInputs.length - 1]!;
      fireEvent.change(wechatInput, { target: { value: "" } });
      expect(wechatInput.getAttribute("aria-invalid")).toBeNull();
      expect(screen.queryByText(en.formValidation.enterName)).toBeNull();
      expect(saveButton.disabled).toBe(false);

      // Submitting again validates and focuses the now-blank saved custom method.
      fireEvent.click(saveButton);
      expect(mocks.mutate).not.toHaveBeenCalled();
      expect(wechatInput.getAttribute("aria-invalid")).toBe("true");
      expect(screen.getByText(en.formValidation.enterName)).toBeTruthy();
      expect(document.activeElement).toBe(wechatInput);
    });
  });

  describe("#1303 error localization", () => {
    it("localizes known mutation errors and falls back on unmapped transport errors in zh", async () => {
      renderSettings({}, "zh");
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        zh.signupFields.contactOptions.phoneSampleLabel,
      );
      const saveButton = screen.getByRole("button", {
        name: zh.signupFields.contactOptions.save,
      });

      fireEvent.change(phoneInput, { target: { value: "+86 138-0000-0000" } });
      fireEvent.click(saveButton);

      act(() => {
        mocks.lastOptions?.onError?.({
          message: "Contact options changed. Reload settings and try again.",
        });
      });
      expect(screen.getByRole("alert").textContent).toContain(
        "联系方式选项已变更，请重新加载设置后重试。",
      );
      expect(screen.getByRole("alert").textContent).not.toContain(
        "Contact options changed",
      );

      // Known browser transport error uses localized network recovery copy rather than raw English.
      act(() => {
        mocks.lastOptions?.onError?.({ message: "Failed to fetch" });
      });
      expect(screen.getByRole("alert").textContent).toContain(
        zh.errorRecovery.network,
      );
      expect(screen.getByRole("alert").textContent).not.toContain(
        "Failed to fetch",
      );

      // Unmapped transport error uses localized fallback rather than raw English.
      act(() => {
        mocks.lastOptions?.onError?.({ message: "Offline" });
      });
      expect(screen.getByRole("alert").textContent).toContain(
        zh.actionReview.failed,
      );
      expect(screen.getByRole("alert").textContent).not.toContain("Offline");
    });

    it("localizes reload failures in zh and keeps local edits intact", async () => {
      const onReload = vi
        .fn<() => Promise<TuteeContactConfig>>()
        .mockRejectedValueOnce(new Error("Offline"))
        .mockRejectedValueOnce(new Error("FORBIDDEN"));

      renderSettings({ onReload }, "zh");
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        zh.signupFields.contactOptions.phoneSampleLabel,
      );
      fireEvent.change(phoneInput, { target: { value: "my-local-edit" } });
      fireEvent.click(
        screen.getByRole("button", {
          name: zh.signupFields.contactOptions.save,
        }),
      );

      act(() => {
        mocks.lastOptions?.onError?.({
          message: "Contact options changed. Reload settings and try again.",
        });
      });
      expect(screen.getByRole("alert").textContent).toContain(
        "联系方式选项已变更，请重新加载设置后重试。",
      );

      // Unmapped transport error on reload -> localized loadFailed fallback.
      fireEvent.click(
        screen.getByRole("button", { name: zh.signupFields.reload }),
      );
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toContain(
          zh.signupFields.loadFailed,
        ),
      );
      expect(screen.getByRole("alert").textContent).not.toContain("Offline");
      expect(phoneInput.value).toBe("my-local-edit");

      // Known error code on reload -> localized catalog message.
      fireEvent.click(
        screen.getByRole("button", { name: zh.signupFields.reload }),
      );
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toContain(
          "你没有权限执行此操作。",
        ),
      );
      expect(screen.getByRole("alert").textContent).not.toContain("FORBIDDEN");
      expect(phoneInput.value).toBe("my-local-edit");
    });

    it("shows QueuedApprovalNotice without an error alert when Coordinator submits a proposal", () => {
      renderSettings({ canApply: false }, "en");
      const phoneInput = screen.getByLabelText<HTMLInputElement>(
        en.signupFields.contactOptions.phoneSampleLabel,
      );
      fireEvent.change(phoneInput, { target: { value: "+86 138" } });
      fireEvent.click(
        screen.getByRole("button", {
          name: en.signupFields.contactOptions.propose,
        }),
      );

      act(() => {
        mocks.lastOptions?.onError?.({
          message: "Queued for approval",
          data: { approvalId: "req-42" },
        });
      });

      expect(screen.getByText(en.approvals.queuedBody)).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(phoneInput.value).toBe("+86 138");
    });
  });
});
