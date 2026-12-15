import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  applyContactMethodPreset,
  contactMentionsPhoneMethod,
  contactPreferenceMissingPhone,
  detectContactMethodPreset,
  extractPhoneDigits,
  formatSignupReportContact,
  hasPhoneNumberDigits,
} from "./contact-preference";

const EN_LABELS = {
  email: "Email",
  text: "Text / SMS",
  call: "Phone Call",
} as const;

const ZH_LABELS = {
  email: "邮箱",
  text: "短信",
  call: "电话",
} as const;

describe("contact-preference helpers", () => {
  it("extracts ASCII and fullwidth digits and detects phone numbers", () => {
    expect(extractPhoneDigits("(555) 123-4567")).toBe("5551234567");
    expect(extractPhoneDigits("１３８-００００-１２３４")).toBe("13800001234");
    expect(hasPhoneNumberDigits("555-0199")).toBe(true);
    expect(hasPhoneNumberDigits("text me after 4pm")).toBe(false);
    expect(hasPhoneNumberDigits("")).toBe(false);
  });

  it("flags phone-only contact preferences when no phone number is present", () => {
    for (const phrase of [
      "text me",
      "Text / SMS",
      "SMS after 4pm",
      "call me please",
      "Phone Call: evenings",
      "iMessage",
      "发短信",
      "短信：下午四点后",
      "打电话给我",
    ]) {
      expect(contactMentionsPhoneMethod(phrase), phrase).toBe(true);
      expect(contactPreferenceMissingPhone(phrase, ""), phrase).toBe(true);
      expect(contactPreferenceMissingPhone(phrase, "   "), phrase).toBe(true);
      expect(
        contactPreferenceMissingPhone(phrase, "555-123-4567"),
        phrase,
      ).toBe(false);
    }
  });

  it("does not false-positive on embedded phone numbers, email, alternative channels, or negations", () => {
    for (const phrase of [
      "Text 555-0199",
      "text me at (555) 123-4567",
      "Email after 4pm",
      "WeChat: alex10",
      "Discord @student",
      "don't call, email me",
      "don't call or text",
      "no phone calls",
      "No phone, please email",
      "不要打电话，发邮件",
      "不要打电话或发短信",
      "text me or email me",
      "短信或微信联系",
      "Llamada telefónica o correo",
      "電話またはメール",
    ]) {
      expect(contactPreferenceMissingPhone(phrase, ""), phrase).toBe(false);
    }
  });

  it("detects phone-based presets across all 8 bundled locales without viewer-side labels", () => {
    for (const phrase of [
      "Text / SMS",
      "Phone Call",
      "短信",
      "电话",
      "電話",
      "Mensaje de texto / SMS",
      "Llamada telefónica",
      "SMS / Texto",
      "Appel téléphonique",
      "SMS / Textnachricht",
      "Anruf",
      "SMS・テキスト",
      "문자 / SMS",
      "전화",
      "Μήνυμα / SMS",
      "Τηλεφωνική κλήση",
    ]) {
      expect(contactPreferenceMissingPhone(phrase, ""), phrase).toBe(true);
      expect(contactPreferenceMissingPhone(phrase, "555-0199"), phrase).toBe(
        false,
      );
    }

    // Cross-locale preset switching strips multi-word foreign presets cleanly.
    expect(
      applyContactMethodPreset("SMS / Texto: après 16h", "email", EN_LABELS),
    ).toBe("Email: après 16h");
    expect(
      applyContactMethodPreset("Llamada telefónica: tarde", "email", EN_LABELS),
    ).toBe("Email: tarde");
  });

  it("recognizes localized contact method labels across non-English locales", () => {
    const esLabels = {
      email: "Correo electrónico",
      text: "Mensaje de texto / SMS",
      call: "Llamada telefónica",
    };
    const next = applyContactMethodPreset("", "call", esLabels);
    expect(next).toBe("Llamada telefónica");
    expect(detectContactMethodPreset(next, esLabels)).toBe("call");
    expect(
      contactPreferenceMissingPhone(next, "", [esLabels.text, esLabels.call]),
    ).toBe(true);
    expect(
      contactPreferenceMissingPhone(next, "555-0199", [
        esLabels.text,
        esLabels.call,
      ]),
    ).toBe(false);
  });

  it("preserves timing notes when switching contact method presets", () => {
    const first = applyContactMethodPreset("after 4pm", "text", EN_LABELS);
    expect(first).toBe("Text / SMS: after 4pm");
    expect(detectContactMethodPreset(first, EN_LABELS)).toBe("text");

    const switched = applyContactMethodPreset(first, "email", EN_LABELS);
    expect(switched).toBe("Email: after 4pm");
    expect(detectContactMethodPreset(switched, EN_LABELS)).toBe("email");

    const clearedPrefix = applyContactMethodPreset(
      switched,
      "other",
      EN_LABELS,
    );
    expect(clearedPrefix).toBe("after 4pm");

    const zhFirst = applyContactMethodPreset("下午四点后", "text", ZH_LABELS);
    expect(zhFirst).toBe("短信: 下午四点后");
    expect(detectContactMethodPreset(zhFirst, ZH_LABELS)).toBe("text");
    expect(applyContactMethodPreset(zhFirst, "call", ZH_LABELS)).toBe(
      "电话: 下午四点后",
    );
  });

  it("includes phone alongside short preferredContact in report contact summaries without duplicating digits", () => {
    expect(
      formatSignupReportContact({
        preferredContact: "text me",
        phone: "555-123-4567",
        email: "tutee@example.test",
      }),
    ).toBe("text me (555-123-4567)");

    expect(
      formatSignupReportContact({
        preferredContact: "Text 555-123-4567 after 4pm",
        phone: "(555) 123-4567",
        email: "tutee@example.test",
      }),
    ).toBe("Text 555-123-4567 after 4pm");

    expect(
      formatSignupReportContact({
        preferredContact: null,
        phone: null,
        email: "tutee@example.test",
      }),
    ).toBe("tutee@example.test");
  });

  it("satisfies phone-presence and preset round-trip invariants (property-based)", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 100 }),
        fc
          .string({ minLength: 1, maxLength: 30 })
          .filter((s) => s.trim().length > 0),
        (preferredContact, nonEmptyPhone) => {
          expect(
            contactPreferenceMissingPhone(preferredContact, nonEmptyPhone),
          ).toBe(false);
        },
      ),
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[0-9]{7,15}$/),
        fc.constantFrom("text me ", "call ", "SMS: ", "短信 "),
        (digits, prefix) => {
          expect(contactPreferenceMissingPhone(`${prefix}${digits}`, "")).toBe(
            false,
          );
        },
      ),
    );

    fc.assert(
      fc.property(
        fc.constantFrom("email", "text", "call"),
        fc.stringMatching(/^[a-zA-Z0-9 ]{0,40}$/),
        (method, rawNote) => {
          const note = rawNote.trim();
          const applied = applyContactMethodPreset(note, method, EN_LABELS);
          expect(detectContactMethodPreset(applied, EN_LABELS)).toBe(method);
        },
      ),
    );

    fc.assert(
      fc.property(
        fc
          .string({ minLength: 1, maxLength: 40 })
          .filter((s) => s.trim().length > 0),
        fc.stringMatching(/^[0-9]{7,11}$/),
        (preferredContact, digits) => {
          const formatted = formatSignupReportContact({
            preferredContact,
            phone: digits,
            email: "a@b.test",
          });
          expect(formatted).not.toBeNull();
          expect(extractPhoneDigits(formatted)).toContain(digits);
        },
      ),
    );
  });
});
