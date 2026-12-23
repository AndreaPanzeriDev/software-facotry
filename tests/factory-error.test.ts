import { describe, expect, it } from "vitest";
import { FactoryError } from "../src/errors/factory-error.js";

describe("FactoryError", () => {
  it("preserves its stable code and conservative defaults", () => {
    const error = new FactoryError({ code: "github_unavailable", message: "GitHub is unavailable" });
    expect(error.code).toBe("github_unavailable");
    expect(error.retryable).toBe(false);
    expect(error.outcome).toBe("known");
    expect(error.toJSON()).toMatchObject({ code: "github_unavailable", outcome: "known" });
  });

  it("records an unknown remote outcome without treating it as a safe retry", () => {
    const error = new FactoryError({
      code: "remote_response_lost",
      message: "The remote response was lost",
      retryable: false,
      outcome: "unknown",
      details: { idempotencyKey: "run-1:create-pr" },
    });
    expect(error.outcome).toBe("unknown");
    expect(error.retryable).toBe(false);
    expect(error.toJSON()).toMatchObject({ details: { idempotencyKey: "run-1:create-pr" } });
  });
});
