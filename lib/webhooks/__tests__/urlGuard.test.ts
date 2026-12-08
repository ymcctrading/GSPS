import { describe, expect, it } from "vitest";
import { isPrivateAddress, validateWebhookUrl } from "@/lib/webhooks/urlGuard";
import { signWebhook, verifyWebhook } from "@/lib/webhooks/sign";

describe("isPrivateAddress", () => {
  it.each(["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "not-an-ip"])(
    "refuses %s",
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(["8.8.8.8", "172.32.0.1", "2606:4700::1111"])("allows %s", (ip) => expect(isPrivateAddress(ip)).toBe(false));
});

describe("validateWebhookUrl", () => {
  it("accepts a public https address", () => {
    expect(validateWebhookUrl("https://hooks.example.com/gsps")).toBeNull();
  });
  it.each([
    "http://hooks.example.com/x",
    "https://user:pw@hooks.example.com/x",
    "https://hooks.example.com:8443/x",
    "https://localhost/x",
    "https://printer.local/x",
    "https://10.1.2.3/x",
    "https://[::1]/x",
    "https://intranet/x",
    "not a url",
  ])("refuses %s", (u) => expect(validateWebhookUrl(u)).not.toBeNull());
});

describe("webhook signatures", () => {
  it("verifies its own signature and refuses a changed body, wrong secret or old timestamp", () => {
    const sig = signWebhook("s3cret", 1000, '{"a":1}');
    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(verifyWebhook("s3cret", 1000, '{"a":1}', sig, 1100)).toBe(true);
    expect(verifyWebhook("s3cret", 1000, '{"a":2}', sig, 1100)).toBe(false);
    expect(verifyWebhook("other", 1000, '{"a":1}', sig, 1100)).toBe(false);
    expect(verifyWebhook("s3cret", 1000, '{"a":1}', sig, 2000)).toBe(false);
  });
});
