import { afterEach, expect, it } from "vitest";
import { applicationClientIp } from "./public-application-intake";

const originalTrustProxy = process.env.SIGNUP_TRUST_PROXY;

afterEach(() => {
  if (originalTrustProxy === undefined) delete process.env.SIGNUP_TRUST_PROXY;
  else process.env.SIGNUP_TRUST_PROXY = originalTrustProxy;
});

it("resolves public intake client IPs exclusively through trustedClientIp", () => {
  delete process.env.SIGNUP_TRUST_PROXY;
  expect(
    applicationClientIp(
      new Headers({
        "x-forwarded-for": "192.0.2.1",
        "x-real-ip": "192.0.2.2",
        "x-signup-client-ip": "192.0.2.3",
      }),
    ),
  ).toBe("unknown");

  process.env.SIGNUP_TRUST_PROXY = "true";
  expect(
    applicationClientIp(
      new Headers({
        "x-forwarded-for": "192.0.2.1",
        "x-real-ip": "192.0.2.2",
      }),
    ),
  ).toBe("unknown");
  expect(
    applicationClientIp(new Headers({ "x-signup-client-ip": "192.0.2.3" })),
  ).toBe("192.0.2.3");
  expect(
    applicationClientIp(
      new Headers({ "x-signup-client-ip": "::ffff:192.0.2.3" }),
    ),
  ).toBe("192.0.2.3");
  expect(
    applicationClientIp(
      new Headers({ "x-signup-client-ip": "2001:0DB8:0001:0002::abcd" }),
    ),
  ).toBe("2001:db8:1:2::/64");
  expect(
    applicationClientIp(
      new Headers({ "x-signup-client-ip": "192.0.2.3, 198.51.100.1" }),
    ),
  ).toBe("unknown");
});
