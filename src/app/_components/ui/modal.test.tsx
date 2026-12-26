/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Modal, NativeDialog, useDialogPending } from "./modal";
import { ProfileDialog } from "../profile-dialog";
import { NotificationViewport, StatusToast } from "./top-toast";
import { IdentityCurtainContext } from "../identity-curtain";
import {
  resetUnsavedChangesPromptSuppression,
  suppressUnsavedChangesPrompts,
} from "../use-unsaved-changes-guard";

beforeEach(() => {
  // jsdom has no browser top layer: exercise our handlers while the runtime suite
  // verifies native inertness and the actual Escape-to-cancel browser behavior.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});
const outsideRoots: HTMLElement[] = [];
afterEach(() => {
  cleanup();
  resetUnsavedChangesPromptSuppression();
  outsideRoots.splice(0).forEach((root) => root.remove());
  vi.restoreAllMocks();
});

function focusTargets() {
  const root = document.createElement("section");
  const opener = document.createElement("button");
  opener.textContent = "Review signup";
  const retry = document.createElement("button");
  retry.textContent = "Retry account details";
  root.append(opener, retry);
  document.body.append(root);
  outsideRoots.push(root);
  opener.focus();
  return { root, opener, retry };
}

it.each(["disabled", "removed"] as const)(
  "returns top-level dismissal focus to the owner recovery when its opener is %s",
  (unavailable) => {
    const { opener, retry } = focusTargets();
    const fallback = vi.fn(() => retry);
    const view = render(
      <Modal
        title="Review signup"
        onClose={vi.fn()}
        returnFocusFallback={fallback}
        footer={<button data-dialog-autofocus>Cancel</button>}
      />,
    );
    if (unavailable === "disabled") opener.disabled = true;
    else opener.remove();
    view.unmount();
    expect(fallback).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(retry);
  },
);

it("prefers the exact usable opener over the owner recovery", () => {
  const { opener, retry } = focusTargets();
  const fallback = vi.fn(() => retry);
  const view = render(
    <Modal
      title="Review signup"
      onClose={vi.fn()}
      returnFocusFallback={fallback}
      footer={null}
    />,
  );
  view.unmount();
  expect(document.activeElement).toBe(opener);
  expect(fallback).not.toHaveBeenCalled();
});

it("prefers a remaining open parent over the owner recovery", () => {
  const { root, opener, retry } = focusTargets();
  const parent = document.createElement("dialog");
  parent.open = true;
  parent.tabIndex = -1;
  root.prepend(parent);
  parent.append(opener);
  opener.focus();
  const fallback = vi.fn(() => retry);
  const view = render(
    <Modal
      title="Child review"
      onClose={vi.fn()}
      returnFocusFallback={fallback}
      footer={null}
    />,
  );
  opener.disabled = true;
  view.unmount();
  expect(document.activeElement).toBe(parent);
  expect(fallback).not.toHaveBeenCalled();
});

it.each(["closed", "removed"] as const)(
  "uses the owner recovery when the captured parent is %s",
  (unavailable) => {
    const { root, opener, retry } = focusTargets();
    const parent = document.createElement("dialog");
    parent.open = true;
    parent.tabIndex = -1;
    root.prepend(parent);
    parent.append(opener);
    opener.focus();
    const view = render(
      <Modal
        title="Child review"
        onClose={vi.fn()}
        returnFocusFallback={() => retry}
        footer={null}
      />,
    );
    opener.disabled = true;
    if (unavailable === "closed") parent.close();
    else parent.remove();
    view.unmount();
    expect(document.activeElement).toBe(retry);
  },
);

it("resolves the latest owner recovery without reopening or refocusing the dialog", () => {
  const { root, opener, retry } = focusTargets();
  const replacement = document.createElement("button");
  replacement.textContent = "Retry current account";
  root.append(replacement);
  const show = vi.spyOn(HTMLDialogElement.prototype, "showModal");
  const modal = (fallback: () => HTMLElement | null) => (
    <Modal
      title="Review signup"
      onClose={vi.fn()}
      returnFocusFallback={fallback}
      footer={<button data-dialog-autofocus>Cancel</button>}
    />
  );
  const view = render(modal(() => retry));
  const dialog = screen.getByRole("dialog");
  const cancel = screen.getByRole("button", { name: "Cancel" });
  view.rerender(modal(() => replacement));
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(document.activeElement).toBe(cancel);
  expect(show).toHaveBeenCalledOnce();
  opener.disabled = true;
  view.unmount();
  expect(document.activeElement).toBe(replacement);
  show.mockRestore();
});

it.each([
  "missing",
  "disabled",
  "disabled fieldset",
  "removed",
  "hidden",
  "inert",
  "display none",
  "hidden ancestor",
  "closed disclosure",
  "closed dialog",
  "not focusable",
] as const)("ignores an unavailable %s owner recovery", (unavailable) => {
  const { root, opener, retry } = focusTargets();
  if (unavailable === "disabled") retry.disabled = true;
  if (unavailable === "removed") retry.remove();
  if (unavailable === "hidden") retry.hidden = true;
  if (unavailable === "inert") root.setAttribute("inert", "");
  if (unavailable === "display none") retry.style.display = "none";
  if (unavailable === "hidden ancestor") root.style.visibility = "hidden";
  if (unavailable === "disabled fieldset") {
    const fieldset = document.createElement("fieldset");
    fieldset.disabled = true;
    root.append(fieldset);
    fieldset.append(retry);
  }
  if (unavailable === "closed disclosure") {
    const details = document.createElement("details");
    root.append(details);
    details.append(document.createElement("summary"), retry);
  }
  if (unavailable === "closed dialog") {
    const dialog = document.createElement("dialog");
    root.append(dialog);
    dialog.append(retry);
  }
  const target = unavailable === "not focusable" ? root : retry;
  const focus = vi.spyOn(target, "focus");
  const view = render(
    <Modal
      title="Review signup"
      onClose={vi.fn()}
      returnFocusFallback={() => (unavailable === "missing" ? null : target)}
      footer={null}
    />,
  );
  opener.disabled = true;
  view.unmount();
  expect(focus).not.toHaveBeenCalled();
  expect(document.activeElement).not.toBe(target);
});

it("does not steal owner recovery focus from another connected control", () => {
  const { root, opener, retry } = focusTargets();
  const elsewhere = document.createElement("button");
  root.append(elsewhere);
  const fallback = vi.fn(() => retry);
  const view = render(
    <Modal
      title="Review signup"
      onClose={vi.fn()}
      returnFocusFallback={fallback}
      footer={null}
    />,
  );
  opener.disabled = true;
  elsewhere.focus();
  view.unmount();
  expect(document.activeElement).toBe(elsewhere);
  expect(fallback).not.toHaveBeenCalled();
});

it("does not steal focus back to a still-usable opener when a replacement surface owns focus", () => {
  const { root, opener, retry } = focusTargets();
  const replacement = document.createElement("button");
  replacement.textContent = "Replacement surface control";
  root.append(replacement);
  const fallback = vi.fn(() => retry);
  const view = render(
    <Modal
      title="Review signup"
      onClose={vi.fn()}
      returnFocusFallback={fallback}
      footer={null}
    />,
  );
  replacement.focus();
  view.unmount();
  expect(opener.disabled).toBe(false);
  expect(document.activeElement).toBe(replacement);
  expect(fallback).not.toHaveBeenCalled();
});

it("skips a nested disclosure summary when an outer disclosure is closed and wraps contenteditable stops", () => {
  render(
    <Modal title="Nested details" onClose={vi.fn()} footer={<button>Close</button>}>
      <details>
        <summary>Outer summary</summary>
        <details>
          <summary>Inner summary</summary>
          <button>Hidden inner</button>
        </details>
      </details>
      <div contentEditable suppressContentEditableWarning tabIndex={0} aria-label="Note editor">
        Hello
      </div>
    </Modal>,
  );
  const close = screen.getByRole("button", { name: "Close" });
  const outerSummary = screen.getByText("Outer summary");
  const editor = screen.getByLabelText("Note editor");
  close.focus();
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(outerSummary);
  fireEvent.keyDown(outerSummary, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(close);
  editor.focus();
  expect(fireEvent.keyDown(editor, { key: "Tab" })).toBe(true);
});

it("suppresses repeated Escape defaults while busy and restores native dismissal afterward", () => {
  const close = vi.fn();
  const view = render(
    <Modal title="Saving changes" busy onClose={close} footer={null} />,
  );
  const dialog = screen.getByRole("dialog", { name: "Saving changes" });
  expect(dialog.getAttribute("closedby")).toBe("none");
  for (let attempt = 0; attempt < 3; attempt++)
    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
  expect(close).not.toHaveBeenCalled();
  view.rerender(<Modal title="Saving changes" onClose={close} footer={null} />);
  expect(dialog.getAttribute("closedby")).toBe("closerequest");
  expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(true);
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(close).toHaveBeenCalledOnce();
});

it("names the dialog, initially focuses the safe action, and restores the opener", () => {
  const opener = document.createElement("button");
  opener.textContent = "Delete meeting";
  document.body.append(opener);
  opener.focus();
  const view = render(
    <Modal
      title="Delete meeting?"
      description="The meeting and its attendance records will be removed."
      onClose={vi.fn()}
      footer={
        <>
          <button data-dialog-autofocus>Cancel</button>
          <button>Delete meeting</button>
        </>
      }
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Delete meeting?" });
  const description = document.getElementById(
    dialog.getAttribute("aria-describedby")!,
  );
  expect(description?.textContent).toContain(
    "attendance records will be removed",
  );
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Cancel" }),
  );
  view.unmount();
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

it("wraps both boundaries while skipping disabled, hidden, inert and negative-tabindex controls", () => {
  render(
    <Modal
      title="Edit meeting"
      onClose={vi.fn()}
      footer={<button>Save meeting</button>}
    >
      <button disabled>Unavailable</button>
      <fieldset disabled>
        <button>Disabled by fieldset</button>
      </fieldset>
      <div hidden>
        <button>Hidden action</button>
      </div>
      <div inert>
        <button>Inert action</button>
      </div>
      <button style={{ display: "none" }}>Invisible action</button>
      <div style={{ display: "none" }}>
        <div>
          <button>Hidden ancestor action</button>
        </div>
      </div>
      <div style={{ visibility: "hidden" }}>
        <button>Invisible ancestor action</button>
      </div>
      <input type="hidden" tabIndex={0} />
      <button tabIndex={-1}>Programmatic only</button>
      <input aria-label="Meeting name" />
      <button>Preview</button>
    </Modal>,
  );
  const first = screen.getByRole("textbox", { name: "Meeting name" });
  const last = screen.getByRole("button", { name: "Save meeting" });
  last.focus();
  expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(first);
  expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(last);
  first.focus();
  expect(fireEvent.keyDown(first, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(first, { key: "a" })).toBe(true);
});

it("skips controls in a closed disclosure while preserving its reachable summary", () => {
  render(
    <Modal
      title="Review request"
      onClose={vi.fn()}
      footer={<button>Close</button>}
    >
      <details>
        <summary>More context</summary>
        <button>Hidden until expanded</button>
      </details>
    </Modal>,
  );
  const close = screen.getByRole("button", { name: "Close" });
  const summary = screen.getByText("More context");
  close.focus();
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(summary);
  fireEvent.keyDown(summary, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(close);
});

it("treats the checked radio as its group's boundary tab stop", () => {
  render(
    <Modal
      title="Choose audience"
      onClose={vi.fn()}
      footer={<button>Apply audience</button>}
    >
      <label>
        <input type="radio" name="audience" />
        Tutors
      </label>
      <label>
        <input type="radio" name="audience" defaultChecked />
        Tutees
      </label>
      <label>
        <input type="radio" name="audience" />
        Everyone
      </label>
    </Modal>,
  );
  const selected = screen.getByRole("radio", { name: "Tutees" });
  const last = screen.getByRole("button", { name: "Apply audience" });
  last.focus();
  fireEvent.keyDown(last, { key: "Tab" });
  expect(document.activeElement).toBe(selected);
  fireEvent.keyDown(selected, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(last);
});

it("uses the first enabled radio when no option is selected", () => {
  render(
    <Modal
      title="Choose audience"
      onClose={vi.fn()}
      footer={<button>Apply audience</button>}
    >
      <label>
        <input type="radio" name="audience" disabled />
        Unavailable
      </label>
      <label>
        <input type="radio" name="audience" />
        Tutors
      </label>
      <label>
        <input type="radio" name="audience" />
        Tutees
      </label>
    </Modal>,
  );
  const last = screen.getByRole("button", { name: "Apply audience" });
  last.focus();
  fireEvent.keyDown(last, { key: "Tab" });
  expect(document.activeElement).toBe(
    screen.getByRole("radio", { name: "Tutors" }),
  );
});

it("keeps same-name radio groups in independent forms as separate tab stops", () => {
  render(
    <Modal title="Independent forms" onClose={vi.fn()} footer={null}>
      <form>
        <label>
          <input type="radio" name="answer" defaultChecked />
          First form
        </label>
      </form>
      <form>
        <label>
          <input type="radio" name="answer" defaultChecked />
          Second form
        </label>
      </form>
    </Modal>,
  );
  const first = screen.getByRole("radio", { name: "First form" });
  const last = screen.getByRole("radio", { name: "Second form" });
  last.focus();
  expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(first);
  expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(last);
});

it("keeps focus on the dialog when every control is disabled", () => {
  render(
    <Modal
      title="Saving meeting"
      busy
      onClose={vi.fn()}
      footer={<button disabled>Saving…</button>}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Saving meeting" });
  expect(document.activeElement).toBe(dialog);
  expect(fireEvent.keyDown(dialog, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(dialog);
  expect(fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(dialog);
});

it("blocks cancellation while busy and recovers focus when the active control becomes disabled", () => {
  const onClose = vi.fn();
  const content = (busy: boolean) => (
    <Modal
      title="Save meeting"
      busy={busy}
      onClose={onClose}
      footer={
        <button data-dialog-autofocus disabled={busy}>
          Cancel
        </button>
      }
    />
  );
  const view = render(content(false));
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Cancel" }),
  );
  view.rerender(content(true));
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("aria-busy")).toBe("true");
  expect(document.activeElement).toBe(dialog);
  const busyCancel = new Event("cancel", { cancelable: true });
  fireEvent(dialog, busyCancel);
  expect(busyCancel.defaultPrevented).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
  view.rerender(content(false));
  const idleCancel = new Event("cancel", { cancelable: true });
  fireEvent(dialog, idleCancel);
  expect(idleCancel.defaultPrevented).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
});

it("recovers dialog focus after the browser blurs a disabled fieldset control to body", () => {
  const content = (busy: boolean) => (
    <Modal title="Save profile" busy={busy} onClose={vi.fn()} footer={null}>
      <fieldset disabled={busy}>
        <button data-dialog-autofocus>Save</button>
      </fieldset>
    </Modal>
  );
  const view = render(content(false));
  screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).blur();
  expect(document.activeElement).toBe(document.body);
  view.rerender(content(true));
  const dialog = screen.getByRole("dialog");
  expect(document.activeElement).toBe(dialog);
  expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
});

it("applies the semantic amber warning wrap only when tone is warning", () => {
  const view = render(
    <Modal title="Neutral dialog" onClose={vi.fn()} footer={null} />,
  );
  const neutral = screen.getByRole("dialog");
  expect(neutral.getAttribute("data-tone")).toBeNull();
  expect(neutral.className).not.toContain("warning-surface");
  view.rerender(
    <Modal
      title="Dangerous action"
      tone="warning"
      onClose={vi.fn()}
      footer={null}
    />,
  );
  const warning = screen.getByRole("dialog");
  expect(warning.getAttribute("data-tone")).toBe("warning");
  expect(warning.className).toContain("warning-surface");
});

it("propagates optional titleLang and titleDir onto the modal heading", () => {
  const view = render(
    <Modal title="Default title" onClose={vi.fn()} footer={null} />,
  );
  const defaultHeading = screen.getByRole("heading", {
    level: 2,
    name: "Default title",
  });
  expect(defaultHeading.getAttribute("lang")).toBeNull();
  expect(defaultHeading.getAttribute("dir")).toBeNull();

  view.rerender(
    <Modal
      title="سياسة البرنامج"
      titleLang="ar"
      titleDir="rtl"
      onClose={vi.fn()}
      footer={null}
    />,
  );
  const rtlHeading = screen.getByRole("heading", {
    level: 2,
    name: "سياسة البرنامج",
  });
  expect(rtlHeading.getAttribute("lang")).toBe("ar");
  expect(rtlHeading.getAttribute("dir")).toBe("rtl");
});

it("gives the modal footer fieldset an accessible name via an sr-only legend", () => {
  render(
    <Modal
      title="Delete meeting?"
      onClose={vi.fn()}
      footer={<button type="button">Cancel</button>}
    />,
  );
  const group = screen.getByRole("group", { name: "Dialog actions" });
  expect(group.tagName).toBe("FIELDSET");
  const legend = group.querySelector("legend");
  expect(legend).not.toBeNull();
  expect(legend?.className).toContain("sr-only");
  expect(legend?.textContent).toBe("Dialog actions");
});

it("blocks Escape, cancel, and backdrop dismissal when preventClose is true while keeping footer controls enabled when busy is false", () => {
  const onModalClose = vi.fn();
  const modalView = render(
    <Modal
      title="Held confirmation"
      busy={false}
      preventClose
      onClose={onModalClose}
      footer={<button type="button">Check request result</button>}
    />,
  );
  const modalDialog = screen.getByRole("dialog", { name: "Held confirmation" });
  const checkButton = screen.getByRole("button", {
    name: "Check request result",
  });
  expect(modalDialog.getAttribute("closedby")).toBe("none");
  expect(modalDialog.getAttribute("aria-busy")).toBe("false");
  expect(checkButton.matches(":disabled")).toBe(false);
  expect(fireEvent.keyDown(modalDialog, { key: "Escape" })).toBe(false);
  const cancelEvent = new Event("cancel", { cancelable: true });
  fireEvent(modalDialog, cancelEvent);
  expect(cancelEvent.defaultPrevented).toBe(true);
  expect(onModalClose).not.toHaveBeenCalled();

  modalView.rerender(
    <Modal
      title="Held confirmation"
      busy={false}
      preventClose={false}
      onClose={onModalClose}
      footer={<button type="button">Check request result</button>}
    />,
  );
  expect(modalDialog.getAttribute("closedby")).toBe("closerequest");
  expect(fireEvent.keyDown(modalDialog, { key: "Escape" })).toBe(true);
  fireEvent(modalDialog, new Event("cancel", { cancelable: true }));
  expect(onModalClose).toHaveBeenCalledOnce();
  modalView.unmount();

  const onBackdropClose = vi.fn();
  const nativeView = render(
    <NativeDialog
      labelledBy="native-title"
      className="card"
      closeOnBackdrop
      busy={false}
      preventClose
      onClose={onBackdropClose}
    >
      <h2 id="native-title">Backdrop guarded</h2>
      <button type="button">Recover</button>
    </NativeDialog>,
  );
  const nativeDialog = screen.getByRole("dialog", { name: "Backdrop guarded" });
  const recoverButton = screen.getByRole("button", { name: "Recover" });
  expect(nativeDialog.getAttribute("closedby")).toBe("none");
  expect(recoverButton.matches(":disabled")).toBe(false);
  fireEvent.click(nativeDialog);
  expect(fireEvent.keyDown(nativeDialog, { key: "Escape" })).toBe(false);
  fireEvent(nativeDialog, new Event("cancel", { cancelable: true }));
  expect(onBackdropClose).not.toHaveBeenCalled();

  nativeView.rerender(
    <NativeDialog
      labelledBy="native-title"
      className="card"
      closeOnBackdrop
      busy={false}
      preventClose={false}
      onClose={onBackdropClose}
    >
      <h2 id="native-title">Backdrop guarded</h2>
      <button type="button">Recover</button>
    </NativeDialog>,
  );
  fireEvent.click(nativeDialog);
  expect(onBackdropClose).toHaveBeenCalledOnce();
});

it.each([
  ["zh", "对话框操作"],
  ["zh-CN", "对话框操作"],
  ["es", "Acciones del diálogo"],
  ["fr", "Actions de la boîte de dialogue"],
  ["de", "Dialogaktionen"],
  ["ja", "ダイアログの操作"],
  ["ko", "대화상자 작업"],
  ["el", "Ενέργειες διαλόγου"],
] as const)(
  "localizes the modal footer fieldset legend for %s",
  (locale, expectedLabel) => {
    render(
      <NextIntlClientProvider locale={locale} messages={{}}>
        <Modal
          title="Localized modal"
          onClose={vi.fn()}
          footer={<button type="button">OK</button>}
        />
      </NextIntlClientProvider>,
    );
    const group = screen.getByRole("group", { name: expectedLabel });
    expect(group.tagName).toBe("FIELDSET");
    expect(group.querySelector("legend")?.textContent).toBe(expectedLabel);
  },
);

it("reads uiPatterns.dialogActions from NextIntlClientProvider messages when provided", () => {
  render(
    <NextIntlClientProvider
      locale="fr"
      messages={{ uiPatterns: { dialogActions: "Actions personnalisées" } }}
    >
      <Modal
        title="Catalog modal"
        onClose={vi.fn()}
        footer={<button type="button">OK</button>}
      />
    </NextIntlClientProvider>,
  );
  const group = screen.getByRole("group", { name: "Actions personnalisées" });
  expect(group.tagName).toBe("FIELDSET");
  expect(group.querySelector("legend")?.textContent).toBe(
    "Actions personnalisées",
  );
});

it("applies localBusy to aria-busy, close guard, focus recovery, and render prop without latching parent DialogWork", () => {
  const onParentClose = vi.fn();
  const onChildClose = vi.fn();
  const tree = (localBusy: boolean) => (
    <Modal
      title="Parent review"
      onClose={onParentClose}
      footer={<button type="button">Close parent</button>}
    >
      <NativeDialog
        labelledBy="child-title"
        className="card"
        busy={false}
        localBusy={localBusy}
        onClose={onChildClose}
      >
        {(childBusy) => (
          <>
            <h2 id="child-title">Child confirmation</h2>
            <button type="button" disabled={childBusy}>
              Confirm child
            </button>
          </>
        )}
      </NativeDialog>
    </Modal>
  );

  const view = render(tree(false));
  const parentDialog = screen.getByRole("dialog", { name: "Parent review" });
  const childDialog = screen.getByRole("dialog", {
    name: "Child confirmation",
  });
  const parentClose = screen.getByRole<HTMLButtonElement>("button", {
    name: "Close parent",
  });
  const childConfirm = screen.getByRole<HTMLButtonElement>("button", {
    name: "Confirm child",
  });

  childConfirm.focus();
  expect(document.activeElement).toBe(childConfirm);

  view.rerender(tree(true));
  expect(childDialog.getAttribute("aria-busy")).toBe("true");
  expect(childDialog.getAttribute("closedby")).toBe("none");
  expect(childConfirm.disabled).toBe(true);
  expect(document.activeElement).toBe(childDialog);
  expect(fireEvent.keyDown(childDialog, { key: "Escape" })).toBe(false);
  fireEvent(childDialog, new Event("cancel", { cancelable: true }));
  expect(onChildClose).not.toHaveBeenCalled();

  // Parent DialogWork must remain unlatched when only child localBusy is true.
  expect(parentDialog.getAttribute("aria-busy")).toBe("false");
  expect(parentDialog.getAttribute("closedby")).toBe("closerequest");
  expect(parentClose.disabled).toBe(false);
});

it("blocks Escape and cancel while idle when dismissible is false without disabling controls", () => {
  const onClose = vi.fn();
  render(
    <Modal
      title="Mandatory gate"
      dismissible={false}
      onClose={onClose}
      footer={<button type="button">Sign Out</button>}
    >
      <input aria-label="Username" />
    </Modal>,
  );
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("closedby")).toBe("none");
  expect(dialog.getAttribute("aria-busy")).toBe("false");
  expect(screen.getByLabelText<HTMLInputElement>("Username").disabled).toBe(
    false,
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Sign Out" })
      .disabled,
  ).toBe(false);
  expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
  const cancel = new Event("cancel", { cancelable: true });
  fireEvent(dialog, cancel);
  expect(cancel.defaultPrevented).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
});

it("spaces stacked body content consistently inside Modal and ProfileDialog", () => {
  const modalView = render(
    <Modal
      title="Review dialog"
      onClose={vi.fn()}
      footer={<button type="button">Close</button>}
    >
      <p>Notice one</p>
      <p>Notice two</p>
    </Modal>,
  );
  expect(screen.getByText("Notice one").parentElement?.className).toContain(
    "space-y-4",
  );
  modalView.unmount();

  const profileView = render(
    <NextIntlClientProvider
      locale="en"
      messages={{ accountProfile: { close: "Close" } }}
    >
      <ProfileDialog title="Arrange Exception" onClose={vi.fn()}>
        <p>Banner one</p>
        <p>Banner two</p>
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("Banner one").parentElement?.className).toContain(
    "space-y-4",
  );
  profileView.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={{ accountProfile: { close: "Close" } }}
    >
      <ProfileDialog title="Wide Editor" size="wide" onClose={vi.fn()}>
        <p>Wide block one</p>
        <p>Wide block two</p>
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("Wide block one").parentElement?.className).toContain(
    "space-y-4",
  );
});

it("forwards ArrowDown/PageDown/Home/End keyboard scrolling to the inner viewport when Modal dialog itself has focus", async () => {
  render(
    <Modal
      title="Long read-only modal"
      onClose={vi.fn()}
      footer={<button type="button">Close</button>}
    >
      <p>Long body content</p>
    </Modal>,
  );
  await act(async () => {
    await Promise.resolve();
  });

  const dialog = screen.getByRole("dialog", { name: "Long read-only modal" });
  const viewport = dialog.querySelector<HTMLElement>("[data-scroll-viewport]")!;
  expect(document.activeElement).toBe(dialog);

  Object.defineProperties(viewport, {
    scrollHeight: { value: 1200, configurable: true },
    clientHeight: { value: 400, configurable: true },
    scrollTop: { value: 0, writable: true, configurable: true },
  });

  fireEvent.keyDown(dialog, { key: "ArrowDown" });
  expect(viewport.scrollTop).toBe(48);

  fireEvent.keyDown(dialog, { key: "PageDown" });
  expect(viewport.scrollTop).toBe(388);

  fireEvent.keyDown(dialog, { key: "End" });
  expect(viewport.scrollTop).toBe(800);

  fireEvent.keyDown(dialog, { key: "Home" });
  expect(viewport.scrollTop).toBe(0);
  expect(document.activeElement).toBe(dialog);
});

it("includes hosted toast controls in containFocus on dismissible modals while excluding background recovery links on mandatory gates", () => {
  const view = render(
    <>
      <Modal
        title="Dismissible dialog"
        onClose={vi.fn()}
        footer={<button type="button">Done</button>}
      >
        <button type="button">Primary field</button>
      </Modal>
      <StatusToast
        tone="warning"
        autoDismiss={false}
        action={<a href="/admin/approvals?request=9">View Request</a>}
      >
        Approval queued
      </StatusToast>
      <NotificationViewport />
    </>,
  );

  const primary = screen.getByRole("button", { name: "Primary field" });
  const dismissToast = screen.getByRole("button", {
    name: "Dismiss notification",
  });
  // Wrapping backward from first dialog stop reaches the last stop (hosted toast dismiss button).
  primary.focus();
  fireEvent.keyDown(primary, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(dismissToast);
  // Wrapping forward from last hosted toast stop returns to first dialog stop.
  fireEvent.keyDown(dismissToast, { key: "Tab" });
  expect(document.activeElement).toBe(primary);

  // Switch to dismissible={false}: Tab must skip the background recovery link inside the toast.
  view.rerender(
    <>
      <Modal
        title="Mandatory gate"
        dismissible={false}
        onClose={vi.fn()}
        footer={<button type="button">Sign Out</button>}
      />
      <StatusToast
        tone="warning"
        autoDismiss={false}
        action={<a href="/admin/approvals?request=9">View Request</a>}
      >
        Approval queued
      </StatusToast>
      <NotificationViewport />
    </>,
  );
  const signOut = screen.getByRole("button", { name: "Sign Out" });
  const link = document.querySelector<HTMLAnchorElement>(
    "[data-toast-viewport] a[href]",
  )!;
  signOut.focus();
  fireEvent.keyDown(signOut, { key: "Tab", shiftKey: true });
  expect(document.activeElement).not.toBe(link);
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Dismiss notification" }),
  );
});

it("enforces unified modal close precedence: dirty confirm, retained immediate close, pending/identity block, and authoritative discard bypass", () => {
  const onRequestClose = vi.fn();
  const onClose = vi.fn();

  function PendingChild({ pending }: { pending: boolean }) {
    useDialogPending(pending);
    return <input aria-label="Editor draft" />;
  }

  const tree = (opts: {
    dirty: boolean;
    pending?: boolean;
    checkingIdentity?: boolean;
  }) => (
    <IdentityCurtainContext.Provider value={opts.checkingIdentity ?? false}>
      <Modal
        title="Destructive editor"
        closeOnBackdrop
        onClose={onClose}
        onRequestClose={onRequestClose}
        confirmDirtyClose={{ dirty: opts.dirty }}
        footer={<button type="button">Save</button>}
      >
        <PendingChild pending={opts.pending ?? false} />
      </Modal>
    </IdentityCurtainContext.Provider>
  );

  // 1. Dirty exit opens ONE confirmation dialog; repeated cancel does not stack.
  const view = render(tree({ dirty: true }));
  const parentDialog = screen.getByRole("dialog", {
    name: "Destructive editor",
  });
  fireEvent(parentDialog, new Event("cancel", { cancelable: true }));
  expect(onRequestClose).not.toHaveBeenCalled();
  expect(
    screen.getByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeTruthy();

  // Keep editing closes only the discard confirmation.
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(
    screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeNull();
  expect(onRequestClose).not.toHaveBeenCalled();

  // Backdrop click while dirty also goes through the single close-request path.
  fireEvent.click(parentDialog);
  const confirmDialog = screen.getByRole("dialog", {
    name: "Discard Unsaved Changes?",
  });
  // Escape on topmost nested discard confirm closes only the confirmation.
  fireEvent(confirmDialog, new Event("cancel", { cancelable: true }));
  expect(
    screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeNull();
  expect(onRequestClose).not.toHaveBeenCalled();

  // Pending write blocks close request completely (no discard prompt opened).
  view.rerender(tree({ dirty: true, pending: true }));
  fireEvent(parentDialog, new Event("cancel", { cancelable: true }));
  expect(
    screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeNull();
  expect(onRequestClose).not.toHaveBeenCalled();

  // Identity verification also blocks close request.
  view.rerender(tree({ dirty: true, checkingIdentity: true }));
  fireEvent(parentDialog, new Event("cancel", { cancelable: true }));
  expect(
    screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeNull();

  // Confirming Discard changes invokes onRequestClose once.
  view.rerender(tree({ dirty: true }));
  fireEvent(parentDialog, new Event("cancel", { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(onRequestClose).toHaveBeenCalledTimes(1);

  // Authoritative identity discard (suppressUnsavedChangesPrompts) bypasses dirty prompt.
  onRequestClose.mockClear();
  const release = suppressUnsavedChangesPrompts();
  try {
    fireEvent(parentDialog, new Event("cancel", { cancelable: true }));
    expect(
      screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
    ).toBeNull();
    expect(onRequestClose).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }

  // Clean/retained-draft close stays immediate (no discard prompt).
  onRequestClose.mockClear();
  view.rerender(tree({ dirty: false }));
  fireEvent(parentDialog, new Event("cancel", { cancelable: true }));
  expect(
    screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeNull();
  expect(onRequestClose).toHaveBeenCalledTimes(1);
});

it("unregisters the modal toast host once via a single idempotent cleanup path on unmount", () => {
  let popoverOpen = false;
  const origMatches = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "matches",
  )?.value as ((this: Element, selector: string) => boolean) | undefined;
  const showPopover = vi.fn(() => {
    popoverOpen = true;
  });
  const hidePopover = vi.fn(() => {
    popoverOpen = false;
  });
  Object.defineProperties(HTMLElement.prototype, {
    showPopover: { configurable: true, value: showPopover },
    hidePopover: { configurable: true, value: hidePopover },
  });
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    if (selector === ":popover-open") {
      return this.hasAttribute("data-toast-viewport") && popoverOpen;
    }
    return origMatches ? origMatches.call(this, selector) : false;
  });

  try {
    const tree = (showModal: boolean) => (
      <>
        {showModal && (
          <Modal
            title="Hosted modal"
            onClose={vi.fn()}
            footer={<button type="button">Close</button>}
          />
        )}
        <StatusToast tone="info" autoDismiss={false}>
          Persistent notice
        </StatusToast>
        <NotificationViewport />
      </>
    );
    const view = render(tree(true));
    const viewport = document.querySelector("[data-toast-viewport]")!;
    expect(viewport.parentElement).toBe(
      screen.getByRole("dialog", { name: "Hosted modal" }),
    );

    hidePopover.mockClear();
    showPopover.mockClear();

    // Unmount only the modal while keeping the NotificationViewport mounted.
    view.rerender(tree(false));

    expect(viewport.parentElement).toBe(document.body);
    // Single-path unregistration repromotes the viewport back to document.body at most once.
    expect(hidePopover).toHaveBeenCalledTimes(1);
    expect(showPopover).toHaveBeenCalledTimes(1);
  } finally {
    delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
    delete (HTMLElement.prototype as { hidePopover?: unknown }).hidePopover;
  }
});
