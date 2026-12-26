import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Client, {
  VerifyIntelligentCaptchaRequest,
  VerifyIntelligentCaptchaResponse,
  VerifyIntelligentCaptchaResponseBody,
} from "@alicloud/captcha20230305";
import { RuntimeOptions } from "@darabonba/typescript";
import { aliyunProvider, resetAliyunClientCacheForTest } from "./aliyun";

beforeEach(() => {
  resetAliyunClientCacheForTest();
});

afterEach(() => {
  resetAliyunClientCacheForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
it("constructs the real installed SDK with valid runtime types, reuses client per credential fingerprint, and rotates on STS change", async () => {
  for (const [key, value] of Object.entries({
    CAPTCHA_PROVIDER: "aliyun-v2",
    ALIYUN_CAPTCHA_PREFIX: "prefix",
    ALIYUN_CAPTCHA_TUTEE_SCENE: "tutee",
    ALIYUN_CAPTCHA_VIEWER_SCENE: "viewer",
    ALIYUN_CAPTCHA_ACCESS_KEY_ID: "test-key-id",
    ALIYUN_CAPTCHA_ACCESS_KEY_SECRET: "test-secret-long-enough",
  }))
    vi.stubEnv(key, value);
  const verify = vi
    .spyOn(Client.prototype, "verifyIntelligentCaptchaWithOptions")
    .mockImplementation(() => {
      // Replace only network delivery, retaining real SDK construction and
      // model classes so the functional suite's fixture cannot hide incompatibility.
      return Promise.resolve(
        new VerifyIntelligentCaptchaResponse({
          statusCode: 200,
          body: new VerifyIntelligentCaptchaResponseBody({
            success: true,
            code: "Success",
            result: { verifyResult: true, verifyCode: "T001" },
          }),
        }),
      );
    });
  expect(await aliyunProvider()!.verify("opaque-proof", "viewer")).toBe(
    "accepted",
  );
  expect(await aliyunProvider()!.verify("opaque-proof-2", "viewer")).toBe(
    "accepted",
  );
  expect(verify).toHaveBeenCalledTimes(2);
  // Same credentials reuse the exact same memoized SDK Client instance.
  expect(verify.mock.contexts[0]).toBeInstanceOf(Client);
  expect(verify.mock.contexts[1]).toBe(verify.mock.contexts[0]);
  const [request, runtime] = verify.mock.calls[0]!;
  expect(request).toBeInstanceOf(VerifyIntelligentCaptchaRequest);
  expect(request).toMatchObject({
    sceneId: "viewer",
    captchaVerifyParam: "opaque-proof",
  });
  expect(runtime).toBeInstanceOf(RuntimeOptions);
  expect(runtime).toMatchObject({
    autoretry: false,
    maxAttempts: 1,
    connectTimeout: 2000,
    readTimeout: 3000,
  });

  // Rotating STS token replaces the single memoized client with a fresh instance.
  vi.stubEnv("ALIYUN_CAPTCHA_SECURITY_TOKEN", "sts-token-rotated-1");
  expect(await aliyunProvider()!.verify("opaque-proof-3", "viewer")).toBe(
    "accepted",
  );
  expect(verify).toHaveBeenCalledTimes(3);
  expect(verify.mock.contexts[2]).toBeInstanceOf(Client);
  expect(verify.mock.contexts[2]).not.toBe(verify.mock.contexts[0]);
});
