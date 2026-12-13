import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { redactSecrets, sanitizeLoggedValue } from "../services/log-redaction";

describe("redactSecrets", () => {
  it("masks the refresh token in URL-encoded OAuth request bodies", () => {
    // Exact shape of the leak found in a user's diagnostics dossier: an
    // axios error dump of the Drive token refresh.
    const logged =
      "data: 'client_id=897939102347-abc.apps.googleusercontent.com&refresh_token=1%2F%2F0h72rEKPlItnQCgYIARAAGBESSQF-L9Ir-beBP22RY0rvf&grant_type=refresh_token'";

    const redacted = redactSecrets(logged);

    assert.ok(!redacted.includes("0h72rEKPlItn"));
    assert.ok(redacted.includes("refresh_token=[REDACTED]"));
    assert.ok(redacted.includes("client_id=897939102347"));
    assert.ok(redacted.includes("grant_type=refresh_token"));
  });

  it("masks client_secret and access_token parameters", () => {
    const redacted = redactSecrets(
      "client_secret=GOCSPX-abc123&access_token=ya29.tokenvalue"
    );

    assert.ok(redacted.includes("client_secret=[REDACTED]"));
    assert.ok(redacted.includes("access_token=[REDACTED]"));
    assert.ok(!redacted.includes("GOCSPX-abc123"));
  });

  it("masks Bearer authorization headers", () => {
    const redacted = redactSecrets(
      "headers: { Authorization: 'Bearer ya29.a0AfH6SMBx123' }"
    );

    assert.ok(!redacted.includes("ya29.a0AfH6SMBx123"));
    assert.ok(redacted.includes("Bearer [REDACTED]"));
  });

  it("masks bare Google access tokens and serialized refresh tokens", () => {
    assert.equal(
      redactSecrets("token: ya29.a0AfH6SMQ"),
      "token: ya29.[REDACTED]"
    );
    assert.equal(
      redactSecrets('{"refreshToken":"1//0abc","k":1}'),
      '{"refreshToken":"[REDACTED]","k":1}'
    );
  });

  it("leaves ordinary text untouched", () => {
    const text = "[Cloud Save] Periodic sync completed { action: 'none' }";

    assert.equal(redactSecrets(text), text);
  });
});

describe("sanitizeLoggedValue", () => {
  const axiosError = Object.assign(
    new Error("Request failed with status code 400"),
    {
      code: "ERR_BAD_REQUEST",
      config: {
        url: "https://oauth2.googleapis.com/token",
        method: "post",
        data: "refresh_token=1%2F%2F0secret",
        headers: { Authorization: "Bearer ya29.abc" },
      },
      response: {
        status: 400,
        data: { error: "invalid_grant", error_description: "Token expired" },
      },
    }
  );

  it("replaces axios errors with a secret-free summary", () => {
    const summary = sanitizeLoggedValue(axiosError) as {
      name: string;
      message: string;
      axiosCode?: string;
      status?: number;
      url?: string;
      responseError?: string;
      config?: unknown;
    };

    assert.equal(summary.name, "Error");
    assert.ok(summary.message.includes("400"));
    assert.equal(summary.axiosCode, "ERR_BAD_REQUEST");
    assert.equal(summary.status, 400);
    assert.equal(summary.url, "https://oauth2.googleapis.com/token");
    assert.ok(summary.responseError?.includes("invalid_grant"));
    assert.ok(summary.responseError?.includes("Token expired"));
    assert.equal(summary.config, undefined);
  });

  it("never exposes the request body or headers of an axios error", () => {
    const summary = JSON.stringify(sanitizeLoggedValue(axiosError));

    assert.ok(!summary.includes("0secret"));
    assert.ok(!summary.includes("ya29.abc"));
    assert.ok(!summary.includes("Bearer"));
  });

  it("passes plain errors through untouched", () => {
    const plainError = new Error("google_drive_reauth_required");

    assert.equal(sanitizeLoggedValue(plainError), plainError);
  });

  it("redacts secrets in plain strings and passes other values through", () => {
    assert.ok(
      (sanitizeLoggedValue("refresh_token=1%2F%2F0xyz") as string).includes(
        "[REDACTED]"
      )
    );
    assert.equal(sanitizeLoggedValue(42), 42);
    assert.equal(sanitizeLoggedValue(null), null);
    assert.deepEqual(sanitizeLoggedValue({ a: 1 }), { a: 1 });
  });
});
