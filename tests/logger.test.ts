import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { FactoryError } from "../src/errors/factory-error.js";
import { createLogger } from "../src/logging/logger.js";
import { redactSecrets } from "../src/logging/redaction.js";

function captureLog() {
  let output = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  return { stream, read: () => output };
}

describe("secret redaction", () => {
  it("redacts nested credentials and secret-bearing strings without mutating the input", () => {
    const input = {
      token: "token-value",
      nested: { apiKey: "api-key-value", ordinary: "visible" },
      url: "https://user:password@example.invalid/path",
    };
    const output = redactSecrets(input) as typeof input;
    expect(JSON.stringify(output)).not.toContain("token-value");
    expect(JSON.stringify(output)).not.toContain("api-key-value");
    expect(JSON.stringify(output)).not.toContain("password@example.invalid");
    expect(output.nested.ordinary).toBe("visible");
    expect(input.token).toBe("token-value");
  });

  it("redacts secrets in structured fields, messages and errors", () => {
    const capture = captureLog();
    const logger = createLogger({ stream: capture.stream });
    logger.info(
      {
        authorization: "Bearer fake-authorization-value",
        nested: { password: "fake-password-value" },
        error: new FactoryError({ code: "test", message: "token=fake-error-token" }),
      },
      "Bearer fake-message-token",
    );
    const output = capture.read();
    expect(output).not.toContain("fake-authorization-value");
    expect(output).not.toContain("fake-password-value");
    expect(output).not.toContain("fake-message-token");
    expect(output).not.toContain("fake-error-token");
    expect(output).toContain("[REDACTED]");
  });
});
