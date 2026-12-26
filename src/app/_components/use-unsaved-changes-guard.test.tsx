/** @vitest-environment jsdom */
import { afterEach, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  isUnsavedChangesPromptSuppressed,
  resetUnsavedChangesPromptSuppression,
  suppressUnsavedChangesPrompts,
  useUnsavedChangesGuard,
} from "./use-unsaved-changes-guard";

afterEach(() => {
  cleanup();
  resetUnsavedChangesPromptSuppression();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function DirtyForm({ dirty }: { dirty: boolean }) {
  useUnsavedChangesGuard(dirty);
  return <input aria-label="Draft" />;
}

function dispatchBeforeUnload() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

it("prevents beforeunload only while dirty without storing drafts in browser storage", () => {
  const view = render(<DirtyForm dirty={false} />);
  expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

  view.rerender(<DirtyForm dirty={true} />);
  expect(dispatchBeforeUnload().defaultPrevented).toBe(true);
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);

  view.rerender(<DirtyForm dirty={false} />);
  expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
});

it("ref-counts multiple dirty forms and removes listener only when all clear or unmount", () => {
  const view = render(
    <>
      <DirtyForm dirty={true} />
      <DirtyForm dirty={true} />
    </>,
  );
  expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

  view.rerender(
    <>
      <DirtyForm dirty={false} />
      <DirtyForm dirty={true} />
    </>,
  );
  expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

  view.unmount();
  expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
});

it("synchronously suppresses beforeunload prompts during identity discard and restores on release", () => {
  render(<DirtyForm dirty={true} />);
  expect(isUnsavedChangesPromptSuppressed()).toBe(false);
  expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

  const release = suppressUnsavedChangesPrompts();
  expect(isUnsavedChangesPromptSuppressed()).toBe(true);
  expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

  release();
  expect(isUnsavedChangesPromptSuppressed()).toBe(false);
  expect(dispatchBeforeUnload().defaultPrevented).toBe(true);
});
