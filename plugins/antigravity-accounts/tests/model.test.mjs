import { describe, expect, test } from "bun:test";
import {
  accountIdForEmail,
  accountPrimaryLabel,
  buildAccountViewState,
  buildSecuritySetCommand,
  classifyAntigravitySessions,
  decodeKeychainValue,
  encodeKeychainValue,
  extractAgyLoginUrl,
  filterAccounts,
  normalizeEmail,
  normalizePolicy,
  parseCredentialPayload,
  parseKeychainAttributes,
  sanitizeAgyLoginAnswer,
  sanitizeDisplayName,
  shortAccountLabel,
  splitLinesChunk,
} from "../model.js";

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("antigravity-accounts credential codec", () => {
  test("round-trips go-keyring-base64 UTF-8 JSON", () => {
    const json = JSON.stringify({
      auth_method: "oauth-personal",
      id_token_email: "alice@example.com",
      token: { access_token: "ya29.test", refresh_token: "1//ref", note: "中文" },
    });
    const encoded = encodeKeychainValue(json);
    expect(encoded.startsWith("go-keyring-base64:")).toBe(true);
    expect(decodeKeychainValue(encoded)).toBe(json);
  });

  test("decodes go-keyring-encoded hex payload", () => {
    const json = '{"token":{"access_token":"abc"}}';
    const hex = Buffer.from(json, "utf8").toString("hex");
    expect(decodeKeychainValue(`go-keyring-encoded:${hex}`)).toBe(json);
  });

  test("extracts email and subject from Google JWT id_token", () => {
    const idToken = makeJwt({
      iss: "https://accounts.google.com",
      sub: "100200300",
      email: "SteffiGrimm331@Gmail.com",
      email_verified: true,
    });
    const payload = JSON.stringify({
      auth_method: "oauth-personal",
      token: {
        access_token: "ya29.abc",
        refresh_token: "1//xyz",
        id_token: idToken,
        expiry: "2026-12-10T15:00:00Z",
      },
    });
    const parsed = parseCredentialPayload(encodeKeychainValue(payload));
    expect(parsed.email).toBe("steffigrimm331@gmail.com");
    expect(parsed.subject).toBe("100200300");
    expect(parsed.accessToken).toBe("ya29.abc");
    expect(parsed.hasRefreshToken).toBe(true);
    expect(parsed.isApiKey).toBe(false);
    expect(parsed.expiresAtMs).toBe(Date.parse("2026-12-10T15:00:00Z"));
  });

  test("falls back to id_token_email when JWT id_token is absent", () => {
    const payload = JSON.stringify({
      id_token_email: "bruce.kong1989@gmail.com",
      token: { access_token: "ya29.only-access", expiry: "0001-01-01T00:00:00Z" },
    });
    const parsed = parseCredentialPayload(payload);
    expect(parsed.email).toBe("bruce.kong1989@gmail.com");
    expect(parsed.hasRefreshToken).toBe(false);
    expect(parsed.expiresAtMs).toBeNull();
  });

  test("marks API key credentials and rejects missing access token for OAuth", () => {
    const apiKey = parseCredentialPayload(JSON.stringify({ auth_method: "gemini-api-key" }));
    expect(apiKey.isApiKey).toBe(true);

    expect(() =>
      parseCredentialPayload(JSON.stringify({ auth_method: "oauth-personal", token: {} })),
    ).toThrow();
  });
});

describe("keychain attribute parsing and security -i builder", () => {
  test("extracts cdat, mdat, keychainPath and changes fingerprint on mdat change", () => {
    const sample1 = [
      'keychain: "/Users/alice/Library/Keychains/login.keychain-db"',
      '    "cdat"<timedate>=0x3230  "20261210130536Z\\000"',
      '    "mdat"<timedate>=0x3230  "20261210130536Z\\000"',
    ].join("\n");
    const sample2 = sample1.replace("130536Z", "130536Z").replace('"mdat"<timedate>=0x3230  "20261210130536Z', '"mdat"<timedate>=0x3230  "20261210140000Z');
    const a1 = parseKeychainAttributes(sample1);
    const a2 = parseKeychainAttributes(sample2);
    expect(a1.createdAt).toBe("20261210130536Z");
    expect(a1.modifiedAt).toBe("20261210130536Z");
    expect(a1.keychainPath).toBe("/Users/alice/Library/Keychains/login.keychain-db");
    expect(a2.modifiedAt).toBe("20261210140000Z");
    expect(a1.fingerprint).not.toBe(a2.fingerprint);
  });

  test("builds safe security -i command and rejects control characters or oversized payloads", () => {
    const line = buildSecuritySetCommand("gemini", "antigravity", "go-keyring-base64:e30=");
    expect(line).toBe('add-generic-password -U -s "gemini" -a "antigravity" -w go-keyring-base64:e30=\n');
    expect(() => buildSecuritySetCommand('gem"ini', "antigravity", "go-keyring-base64:e30=")).toThrow();
    expect(() => buildSecuritySetCommand("gemini", "antigravity", `go-keyring-base64:${"A".repeat(4200)}`)).toThrow();
  });
});

describe("account helpers, filtering, and session classification", () => {
  test("normalizes emails, IDs, policies, and labels", () => {
    expect(normalizeEmail(" Alice@Example.COM ")).toBe("alice@example.com");
    expect(normalizeEmail("not-an-email")).toBeNull();
    expect(accountIdForEmail("Alice@Example.COM")).toBe("google:alice@example.com");
    expect(normalizePolicy("ask")).toBe("ask");
    expect(normalizePolicy("bogus")).toBe("restart_idle");
    expect(sanitizeDisplayName("  Work   Account  ")).toBe("Work Account");
    expect(shortAccountLabel({ email: "steffigrimm331@gmail.com", display_name: null })).toBe("steffigrimm331");
    expect(shortAccountLabel({ email: "steffigrimm331@gmail.com", display_name: "Personal" })).toBe("Personal");
    expect(accountPrimaryLabel({ email: "a@b.com", display_name: null })).toBe("a@b.com");
  });

  test("filters accounts by email or display_name", () => {
    const accounts = [
      { id: "1", email: "steffigrimm331@gmail.com", display_name: "Work" },
      { id: "2", email: "bruce.kong1989@gmail.com", display_name: null },
    ];
    expect(filterAccounts(accounts, "")).toHaveLength(2);
    expect(filterAccounts(accounts, "bruce").map((a) => a.id)).toEqual(["2"]);
    expect(filterAccounts(accounts, "work").map((a) => a.id)).toEqual(["1"]);
  });

  test("classifies live antigravity sessions into idle vs busy and ignores hibernated or other agents", () => {
    const directory = {
      conversations: [
        { acp: { sid: "s-idle", agent: "antigravity" } },
        { acp: { sid: "s-busy", agent: "antigravity" } },
        { acp: { sid: "s-wait", agent: "antigravity" } },
        { acp: { sid: "s-hibernated", agent: "antigravity" } },
        { acp: { sid: "s-claude", agent: "claude" } },
      ],
    };
    const states = [
      { id: "s-idle", status: "idle" },
      { id: "s-busy", status: "running" },
      { id: "s-wait", status: "needs_you" },
      { id: "s-claude", status: "idle" },
    ];
    const classified = classifyAntigravitySessions(directory, states, (s) => s.status);
    expect(classified).toEqual({
      idleIds: ["s-idle"],
      busyIds: ["s-busy", "s-wait"],
    });
  });

  test("buildAccountViewState detects matched active login vs unsaved login without reading secret", () => {
    const accounts = [
      { id: "google:a@gmail.com", email: "a@gmail.com", display_name: null },
      { id: "google:b@gmail.com", email: "b@gmail.com", display_name: null },
    ];
    const matched = buildAccountViewState({
      accounts,
      selectedAccountId: "google:a@gmail.com",
      policy: "restart_idle",
      keychainPresent: true,
      keychainFingerprint: "fp-1",
      lastSyncedFingerprint: "fp-1",
      lastSyncedEmail: "a@gmail.com",
      supported: true,
    });
    expect(matched.activeAccountId).toBe("google:a@gmail.com");
    expect(matched.hasUnsavedLogin).toBe(false);
    expect(matched.accounts.find((a) => a.id === "google:a@gmail.com").isCurrent).toBe(true);

    const changed = buildAccountViewState({
      accounts,
      selectedAccountId: "google:a@gmail.com",
      policy: "keep_running",
      keychainPresent: true,
      keychainFingerprint: "fp-new",
      lastSyncedFingerprint: "fp-1",
      lastSyncedEmail: "a@gmail.com",
      supported: true,
    });
    expect(changed.activeAccountId).toBeNull();
    expect(changed.hasUnsavedLogin).toBe(true);
  });
});

describe("agy interactive login helpers", () => {
  test("extractAgyLoginUrl accepts valid Google OAuth links and rejects others", () => {
    const valid =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=abc123";
    expect(extractAgyLoginUrl(`  ${valid}\n`)).toBe(valid);
    expect(extractAgyLoginUrl("Open this link in a browser to log in with Google:")).toBeNull();
    expect(extractAgyLoginUrl("https://evil.example/o/oauth2/v2/auth?response_type=code")).toBeNull();
    expect(
      extractAgyLoginUrl(
        "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fother.test&response_type=code&state=abc",
      ),
    ).toBeNull();
  });

  test("sanitizeAgyLoginAnswer accepts bare auth code or callback URL and rejects invalid input", () => {
    expect(sanitizeAgyLoginAnswer("  4/0Abco6Uk8lPzmYB  ")).toBe("4/0Abco6Uk8lPzmYB");
    const callback =
      "https://antigravity.google/oauth-callback?state=abc&code=4/0Abc&scope=email";
    expect(sanitizeAgyLoginAnswer(callback)).toBe(callback);
    expect(sanitizeAgyLoginAnswer("bad\ncode")).toBeNull();
    expect(sanitizeAgyLoginAnswer("code with spaces")).toBeNull();
    expect(sanitizeAgyLoginAnswer("https://evil.test/cb?code=123")).toBeNull();
  });

  test("splitLinesChunk buffers incomplete lines across streamed chunks", () => {
    const s1 = splitLinesChunk("", "Open this link:\nhttps://accounts.google");
    expect(s1.lines).toEqual(["Open this link:"]);
    expect(s1.rest).toBe("https://accounts.google");
    const s2 = splitLinesChunk(s1.rest, ".com/o/oauth2/auth\nPaste code:");
    expect(s2.lines).toEqual(["https://accounts.google.com/o/oauth2/auth"]);
    expect(s2.rest).toBe("Paste code:");
  });
});
