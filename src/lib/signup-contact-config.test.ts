import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DEFAULT_TUTEE_CONTACT_CONFIG,
  applyConfiguredContactMethod,
  configuredContactRequiresPhone,
  createCustomContactMethodId,
  detectConfiguredContactMethod,
  missingPhoneForStoredContact,
  resolveContactMethods,
  tuteeContactConfig,
} from "./signup-contact-config";

const EN_BUILTIN = {
  email: "Email",
  text: "Text / SMS",
  call: "Phone Call",
  other: "Other",
} as const;

describe("signup-contact-config", () => {
  it("falls back safely to default config for missing, legacy, or malformed JSON", () => {
    expect(tuteeContactConfig(null)).toEqual(DEFAULT_TUTEE_CONTACT_CONFIG);
    expect(tuteeContactConfig({ tutee: { phone: "optional" } })).toEqual(
      DEFAULT_TUTEE_CONTACT_CONFIG,
    );
    expect(
      tuteeContactConfig({ tuteeContact: { version: 2, methods: [] } }).methods,
    ).toEqual(DEFAULT_TUTEE_CONTACT_CONFIG.methods);
  });

  it("parses valid admin-defined custom methods and editable samples", () => {
    const parsed = tuteeContactConfig({
      tutee: { phone: "optional" },
      tuteeContact: {
        version: 3,
        phoneSample: "e.g. +86 138-0000-0000",
        contactSample: "e.g. WeChat ID or best time after 4pm",
        methods: [
          {
            id: "wechat",
            label: "WeChat",
            requiresPhone: false,
            sample: "e.g. WeChat ID: myhandle",
          },
          {
            id: "whatsapp",
            label: "WhatsApp",
            requiresPhone: true,
            sample: "e.g. Best after 5pm",
          },
          { id: "other", label: "", requiresPhone: false, sample: "" },
        ],
      },
    });
    expect(parsed.version).toBe(3);
    expect(parsed.phoneSample).toBe("e.g. +86 138-0000-0000");
    expect(parsed.contactSample).toBe("e.g. WeChat ID or best time after 4pm");
    expect(parsed.methods).toHaveLength(3);

    const resolved = resolveContactMethods(parsed, EN_BUILTIN);
    expect(resolved[0]?.label).toBe("WeChat");
    expect(resolved[1]?.requiresPhone).toBe(true);
    expect(resolved[2]?.label).toBe("Other");

    // Applying custom methods preserves notes and detects custom phone requirements.
    const pickedWechat = applyConfiguredContactMethod(
      "after 4pm",
      resolved[0]!,
      resolved,
    );
    expect(pickedWechat).toBe("WeChat: after 4pm");
    expect(
      detectConfiguredContactMethod(pickedWechat, resolved, EN_BUILTIN),
    ).toBe("wechat");
    expect(
      configuredContactRequiresPhone(pickedWechat, resolved, "wechat"),
    ).toBe(false);

    const switchedWhatsapp = applyConfiguredContactMethod(
      pickedWechat,
      resolved[1]!,
      resolved,
    );
    expect(switchedWhatsapp).toBe("WhatsApp: after 4pm");
    expect(
      detectConfiguredContactMethod(switchedWhatsapp, resolved, EN_BUILTIN),
    ).toBe("whatsapp");
    expect(
      configuredContactRequiresPhone(switchedWhatsapp, resolved, "whatsapp"),
    ).toBe(true);
  });

  it("generates unique schema-safe custom method IDs", () => {
    expect(createCustomContactMethodId("WeChat", ["email", "text"])).toBe(
      "wechat",
    );
    expect(createCustomContactMethodId("WeChat", ["wechat"])).toBe("wechat-2");
    expect(createCustomContactMethodId("微信", ["email"])).toBe("method");
  });

  it("honors admin requiresPhone overrides in both directions and avoids prefix shadowing", () => {
    const config = tuteeContactConfig({
      tuteeContact: {
        version: 4,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "text", label: "", requiresPhone: false, sample: "" },
          { id: "wechat", label: "WeChat", requiresPhone: true, sample: "" },
          {
            id: "wechat-video",
            label: "WeChat Video",
            requiresPhone: false,
            sample: "",
          },
          { id: "signal", label: "Signal", requiresPhone: true, sample: "" },
          { id: "other", label: "", requiresPhone: true, sample: "" },
        ],
      },
    });
    const resolved = resolveContactMethods(config, EN_BUILTIN);

    // Explicit requiresPhone: false on "text" is respected when no extra phone phrasing is added.
    expect(configuredContactRequiresPhone("Text / SMS", resolved, "text")).toBe(
      false,
    );
    // Explicit requiresPhone: true on "WeChat" is respected even though WeChat is normally non-phone.
    expect(
      configuredContactRequiresPhone("WeChat: myhandle", resolved, "wechat"),
    ).toBe(true);
    // Blank preferredContact never triggers requiresPhone even if "other" is flagged.
    expect(configuredContactRequiresPhone("", resolved, "other")).toBe(false);
    // When "other" has requiresPhone: true, free-text entries require a phone number unless one is provided/embedded (#1511).
    expect(
      detectConfiguredContactMethod(
        "Meet by the library",
        resolved,
        EN_BUILTIN,
      ),
    ).toBe("other");
    expect(
      configuredContactRequiresPhone("Meet by the library", resolved, "other"),
    ).toBe(true);
    expect(
      configuredContactRequiresPhone("Meet by the library", resolved),
    ).toBe(true);
    expect(
      missingPhoneForStoredContact("Meet by the library", null, config),
    ).toBe(true);
    expect(
      missingPhoneForStoredContact(
        "Meet by the library",
        "555-123-4567",
        config,
      ),
    ).toBe(false);
    expect(
      missingPhoneForStoredContact(
        "Meet by the library (555-123-4567)",
        null,
        config,
      ),
    ).toBe(false);
    // "Other" marked requiresPhone must not falsely flag a non-other method whose note starts with "Other".
    const emailAndOtherConfig = tuteeContactConfig({
      tuteeContact: {
        version: 5,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "email", label: "", requiresPhone: false, sample: "" },
          { id: "other", label: "", requiresPhone: true, sample: "" },
        ],
      },
    });
    const emailAndOtherResolved = resolveContactMethods(
      emailAndOtherConfig,
      EN_BUILTIN,
    );
    expect(
      configuredContactRequiresPhone(
        "Email: Other afternoons work",
        emailAndOtherResolved,
        "email",
      ),
    ).toBe(false);
    expect(
      missingPhoneForStoredContact(
        "Email: Other afternoons work",
        null,
        emailAndOtherConfig,
      ),
    ).toBe(false);
    // Default optional "other" behavior: ordinary notes do not require phone, while phone phrasing still does.
    const defaultResolved = resolveContactMethods(
      DEFAULT_TUTEE_CONTACT_CONFIG,
      EN_BUILTIN,
    );
    expect(
      configuredContactRequiresPhone(
        "Meet by the library",
        defaultResolved,
        "other",
      ),
    ).toBe(false);
    expect(
      missingPhoneForStoredContact(
        "Meet by the library",
        null,
        DEFAULT_TUTEE_CONTACT_CONFIG,
      ),
    ).toBe(false);
    expect(
      missingPhoneForStoredContact(
        "Please text me after 5pm",
        null,
        DEFAULT_TUTEE_CONTACT_CONFIG,
      ),
    ).toBe(true);
    expect(
      missingPhoneForStoredContact(
        "Please text me at 555-123-4567",
        null,
        DEFAULT_TUTEE_CONTACT_CONFIG,
      ),
    ).toBe(false);
    // Cross-locale Chinese stored-contact checks when "other" requires a phone number (#1511).
    expect(
      missingPhoneForStoredContact(
        "邮箱：下午4点后",
        null,
        emailAndOtherConfig,
      ),
    ).toBe(false);
    expect(
      missingPhoneForStoredContact(
        "邮箱：其他时间也可以",
        null,
        emailAndOtherConfig,
      ),
    ).toBe(false);
    expect(
      missingPhoneForStoredContact(
        "图书馆门口见",
        null,
        emailAndOtherConfig,
      ),
    ).toBe(true);
    expect(
      missingPhoneForStoredContact(
        "图书馆门口见 13800138000",
        null,
        emailAndOtherConfig,
      ),
    ).toBe(false);
    // Longest-label-first avoids "WeChat" shadowing "WeChat Video".
    expect(
      detectConfiguredContactMethod(
        "WeChat Video: evenings",
        resolved,
        EN_BUILTIN,
      ),
    ).toBe("wechat-video");
    expect(
      applyConfiguredContactMethod(
        "WeChat Video: evenings",
        resolved[0]!,
        resolved,
      ),
    ).toBe("Text / SMS: evenings");
  });

  it("satisfies round-trip parsing and method switching invariants (property-based)", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{1,20}$/),
        fc.stringMatching(/^[A-Za-z0-9 ]{0,30}$/),
        fc.boolean(),
        (rawLabel, rawNote, requiresPhone) => {
          const label = rawLabel.trim();
          if (!label) return;
          const note = rawNote.trim();
          const config = tuteeContactConfig({
            tuteeContact: {
              version: 1,
              phoneSample: "e.g. 555-0100",
              contactSample: "e.g. evenings",
              methods: [
                { id: "custom-a", label, requiresPhone, sample: "" },
                { id: "other", label: "", requiresPhone: false, sample: "" },
              ],
            },
          });
          const resolved = resolveContactMethods(config, EN_BUILTIN);
          const applied = applyConfiguredContactMethod(
            note,
            resolved[0]!,
            resolved,
          );
          expect(
            detectConfiguredContactMethod(applied, resolved, EN_BUILTIN),
          ).toBe("custom-a");
          if (requiresPhone) {
            expect(
              configuredContactRequiresPhone(applied, resolved, "custom-a"),
            ).toBe(true);
          }
        },
      ),
    );
  });

  it("enforces requiresPhone consistently for the Other method across signup and stored-contact checks (property-based, #1511)", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z][A-Za-z ]{2,24}$/),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (rawNote, otherRequiresPhone, hasStandalonePhone, embedDigits) => {
          const note = rawNote.trim();
          if (!note) return;
          const contactText = embedDigits ? `${note} 555-123-4567` : note;
          const config = tuteeContactConfig({
            tuteeContact: {
              version: 1,
              phoneSample: "",
              contactSample: "",
              methods: [
                { id: "email", label: "", requiresPhone: false, sample: "" },
                {
                  id: "other",
                  label: "",
                  requiresPhone: otherRequiresPhone,
                  sample: "",
                },
              ],
            },
          });
          const resolved = resolveContactMethods(config, EN_BUILTIN);
          const detected = detectConfiguredContactMethod(
            contactText,
            resolved,
            EN_BUILTIN,
          );
          if (detected !== "other") return;

          const phone = hasStandalonePhone ? "555-0199" : null;
          if (otherRequiresPhone) {
            expect(
              configuredContactRequiresPhone(contactText, resolved, "other"),
            ).toBe(true);
            expect(configuredContactRequiresPhone(contactText, resolved)).toBe(
              true,
            );
            expect(missingPhoneForStoredContact(contactText, phone, config)).toBe(
              !hasStandalonePhone && !embedDigits,
            );
          } else {
            expect(missingPhoneForStoredContact(contactText, phone, config)).toBe(
              !hasStandalonePhone &&
                !embedDigits &&
                configuredContactRequiresPhone(contactText, resolved),
            );
          }
        },
      ),
    );
  });
});
