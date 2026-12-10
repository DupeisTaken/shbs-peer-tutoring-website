import type { AbstractIntlMessages } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";

import {
  applyClientMessageOverrides,
  getI18nBundleRegistry,
} from "./apply-overrides";

afterEach(() => {
  delete getI18nBundleRegistry().__testSyntheticLocale;
});

describe("applyClientMessageOverrides", () => {
  it("returns the base reference unchanged when there are no override rows", () => {
    const base: AbstractIntlMessages = {
      common: { save: "Save", cancel: "Cancel" },
    };

    expect(applyClientMessageOverrides(base, [])).toBe(base);
  });

  it("applies copy-on-write updates without mutating the base object or untouched sibling subtrees", () => {
    const untouchedSibling: AbstractIntlMessages = {
      signIn: "Sign in",
    };
    const commonBranch: AbstractIntlMessages = {
      save: "Save",
      cancel: "Cancel",
    };
    const base: AbstractIntlMessages = {
      common: commonBranch,
      auth: untouchedSibling,
    };

    const updated = applyClientMessageOverrides(base, [
      { key: "common.save", value: "Save changes" },
      { key: "common.cancel", value: "Discard" },
    ]);

    expect(updated).not.toBe(base);
    expect(updated.common).not.toBe(commonBranch);
    expect(updated.auth).toBe(untouchedSibling);
    expect(updated).toEqual({
      common: { save: "Save changes", cancel: "Discard" },
      auth: { signIn: "Sign in" },
    });
    expect(base).toEqual({
      common: { save: "Save", cancel: "Cancel" },
      auth: { signIn: "Sign in" },
    });
  });

  it("creates missing nested paths, replaces non-object intermediates, and applies later rows last", () => {
    const base = {
      title: "Original",
      leafToBranch: "formerly-string",
      arrayToBranch: ["a", "b"],
    } as unknown as AbstractIntlMessages;

    const updated = applyClientMessageOverrides(base, [
      { key: "title", value: "First" },
      { key: "title", value: "Second" },
      { key: "brandNew.deep.label", value: "Deep value" },
      { key: "leafToBranch.nested", value: "Promoted" },
      { key: "arrayToBranch.child", value: "Replaced array" },
    ]);

    expect(updated).toEqual({
      title: "Second",
      leafToBranch: { nested: "Promoted" },
      arrayToBranch: { child: "Replaced array" },
      brandNew: { deep: { label: "Deep value" } },
    });
    expect(base.title).toBe("Original");
    expect(base.leafToBranch).toBe("formerly-string");
    expect(Array.isArray(base.arrayToBranch)).toBe(true);
  });

  it("blocks prototype-pollution segments while still applying safe overrides", () => {
    const base: AbstractIntlMessages = {
      common: { save: "Save" },
    };

    const updated = applyClientMessageOverrides(base, [
      { key: "__proto__.polluted", value: "bad" },
      { key: "common.__proto__.polluted", value: "bad" },
      { key: "constructor.prototype.polluted", value: "bad" },
      { key: "a.prototype.b", value: "bad" },
      { key: "common.constructor", value: "bad" },
      { key: "common.save", value: "Safe Save" },
    ]);

    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    expect("polluted" in {}).toBe(false);
    expect(Object.hasOwn(updated, "constructor")).toBe(false);
    expect(Object.hasOwn(updated, "a")).toBe(false);
    expect(typeof updated.common).toBe("object");
    expect(Object.hasOwn(updated.common as object, "constructor")).toBe(false);
    expect(updated).toEqual({
      common: { save: "Safe Save" },
    });
  });

  it("ignores empty or malformed dot paths while keeping valid sibling rows", () => {
    const base: AbstractIntlMessages = {
      common: { save: "Save" },
    };

    const updated = applyClientMessageOverrides(base, [
      { key: "", value: "empty" },
      { key: ".", value: "dot" },
      { key: "...", value: "dots" },
      { key: ".leading", value: "leading" },
      { key: "trailing.", value: "trailing" },
      { key: "common..save", value: "double-dot" },
      { key: "common.ok", value: "OK" },
    ]);

    expect(updated).toEqual({
      common: { save: "Save", ok: "OK" },
    });
  });
});

describe("getI18nBundleRegistry", () => {
  it("returns a shared global registry across calls", () => {
    const first = getI18nBundleRegistry();
    first.__testSyntheticLocale = { greeting: "Hello" };

    const second = getI18nBundleRegistry();
    expect(second).toBe(first);
    expect(second.__testSyntheticLocale).toEqual({ greeting: "Hello" });
  });
});
