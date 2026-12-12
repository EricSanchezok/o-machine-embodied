/**
 * `shared/redaction.ts` — Secret redaction utility shared across connection, observation,
 * projection, policy, and interface layers.
 *
 * Boundary: zero internal imports. Scrubs registered secrets (e.g. AuthMe passwords) before
 * any string can reach logs, `body.perception`, `body.tool_result`, or `body.event`.
 */

export class SecretRedactor {
  private readonly registeredSecrets = new Set<string>();

  register(secret?: string): void {
    if (secret && secret.trim().length >= 3) {
      this.registeredSecrets.add(secret);
    }
  }

  scrub(text: string): string {
    let sanitized = text;
    for (const secret of this.registeredSecrets) {
      if (sanitized.includes(secret)) {
        sanitized = sanitized.split(secret).join("[REDACTED]");
      }
    }
    return sanitized;
  }
}
