const REDACTED = "[REDACTED]";
const SENSITIVE_KEY = /(?:^|[_-])(?:api[_-]?key|token|secret|password|passwd|authorization|credential|dsn|private[_-]?key)$|(?:password|passwd|secret|token|apikey|credential|dsn)$/i;

function redactString(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, `Bearer ${REDACTED}`)
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    .replace(/\b(?:ghp_[A-Za-z0-9_=-]{8,}|github_pat_[A-Za-z0-9_=-]{8,})\b/g, REDACTED)
    .replace(
      /\b(api[_-]?key|token|secret|password|passwd|authorization|dsn)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      (_match, key: string, separator: string) => `${key}${separator}${REDACTED}`,
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${REDACTED}@`);
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

/** Return a log-safe copy without mutating the original value. */
export function redactSecrets(value: unknown): unknown {
  const seen = new WeakSet<object>();

  function visit(input: unknown, depth: number): unknown {
    if (typeof input === "string") return redactString(input);
    if (input === null || typeof input !== "object") return input;
    if (depth > 20) return "[MaxDepth]";
    if (seen.has(input)) return "[Circular]";
    seen.add(input);

    if (input instanceof Error) {
      const output: Record<string, unknown> = {
        name: input.name,
        message: redactString(input.message),
      };
      if (input.stack) output.stack = redactString(input.stack);
      for (const [key, nested] of Object.entries(input)) {
        output[key] = isSensitiveKey(key) ? REDACTED : visit(nested, depth + 1);
      }
      return output;
    }

    if (Array.isArray(input)) {
      return input.map((item) => visit(item, depth + 1));
    }

    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(input)) {
      output[key] = isSensitiveKey(key) ? REDACTED : visit(nested, depth + 1);
    }
    return output;
  }

  return visit(value, 0);
}
