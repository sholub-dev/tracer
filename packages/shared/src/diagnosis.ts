// Backstop for explicit advice, independent of the semantic reviewer.
export function suggestsFix(text: string) {
  const plain = text.normalize("NFKC").replace(/[\u200B-\u200D\uFEFF*_`#]/g, "").replace(/[\r\n]+/g, ". ").replace(/\s+/g, " ").trim();
  // A measured dimension or a test name can begin with an action noun.
  const message = plain.replace(/^retry(?=\s*=| test$)/i, "Measured retry");
  const imperative = /(?:^|[.!?;:"]\s*|[•-]\s+)(?:(?:please|consider|try|just|first|then)\s+)*(?:(?:restart|redeploy|revert|roll back|retry|reconfigure|reinstall|rebuild|reboot|upgrade|downgrade|scale (?:up|down)|rotate|flush|purge|disable|enable|hotfix|patch)\b(?!\s+(?:was|is|has|had|failed|succeeded|completed|attempts?|counts?|time|policy|status|events?|rate|delay|limit|loop|storm|requests?|errors?|spike|budget|observed|increased|decreased|detected|triggered|occurred|of)\b)|(?:add|write|introduce|implement|create)\s+(?:a |the )?(?:guard|check|regression test|unit test|retry|fallback|timeout)\b)/i;
  if (imperative.test(message)) return true;
  if (/\b(?:Restart|Redeploy|Revert|Roll back|Patch|Disable|Enable|Reboot|Upgrade|Reconfigure|Flush|Purge) (?:the|your|this|that|a|an) /u.test(message)) return true;
  if (/\b(?:next step|remedy|workaround|fix|solution|mitigation|resolution) (?:is |would be )?(?:to )?(?:restart|redeploy|revert|roll back|patch|disable|enable|upgrade|increase|decrease|replace|change|add|update)\b/i.test(message)) return true;
  if (/\b(?:consider|try|recommend|suggest) (?:restarting|redeploying|reverting|increasing|decreasing|disabling|enabling|reconfiguring|upgrading|rolling back)\b/i.test(plain)) return true;
  if (/\b(?:please|you (?:can|should)) (?:try again|retry)\b/i.test(plain)) return true;
  if (
    /\b(?:recommend(?:s|ed|ing)?|suggest(?:s|ed|ing)?|advise[ds]?)\s+(?:to\s+)?(?:restart|redeploy|roll back|revert|patch|upgrade|increase|disable|enable|replace|add|install|configure|change|update)\w*\b/i.test(
      plain,
    )
  )
    return true;
  return /\b(?:you (?:should|could|need to|can fix)|we (?:should|recommend)|I (?:recommend|suggest)|to (?:fix|remedy|mitigate) (?:this|it|the)|(?:proposed|recommended|suggested) (?:change|fix|patch|mitigation)|(?:would|will) (?:fix|resolve|prevent) (?:this|the)|(?:fix|workaround|remediation|mitigation|solution)\s*:)|(?:^|[.!?]\s+|:\s+)(?:restart|redeploy|roll back|revert|patch|upgrade|increase|disable|enable|replace|add|install|configure|change|update)\s+(?:the |a |an |your |this |that )/i.test(
    plain,
  );
}

/** Never render untrusted recommendations as part of an answer, including table labels and nested values. */
export function containsAdvice(data: unknown): boolean {
  if (typeof data === "string") return suggestsFix(data);
  if (Array.isArray(data)) return data.some(containsAdvice);
  if (!data || typeof data !== "object") return false;
  return Object.entries(data).some(([field, value]) => suggestsFix(field) || containsAdvice(value));
}

const SECRET_KEY = /(password|passwd|secret|token|api[_-]?key)(["']?\s*[:=]\s*)(?:"([^"\s]+)"|'([^'\s]+)'|([^\s"'&|<>,;)}]+))/gi;
// A short value, a number or a plain word after the key is prose ("token = 401", "token=missing"), not a secret.
const secretValue = (v: string) => v.length >= 8 && /[a-z]/i.test(v) && !/^[a-z-]+$/i.test(v);

export function redactSecrets(text: string): string {
  return text
    // Secrets first: a later rule can cut one into parts that no longer match. Each key shape has a boundary and a minimum length, so prose such as "risk-based" stays.
    .replace(/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*/g, "[secret]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, "[secret]")
    .replace(/\bNR[A-Z]{2}-[A-Za-z0-9]{20,}/g, "[secret]")
    .replace(/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, "[secret]")
    .replace(/\bA[KS]IA[A-Z0-9]{16}\b/g, "[secret]")
    .replace(/\b(?:gh[pousr]|github_pat)_\w{20,}/g, "[secret]")
    .replace(/\bAIza[\w-]{30,}/g, "[secret]")
    // "Bearer" as the scheme has a capital and a token-shaped value; "the bearer authentication-middleware check" is prose.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g, "Bearer [secret]")
    .replace(/\b(Authorization["']?\s*[:=]\s*["']?Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[secret]")
    .replace(SECRET_KEY, (all, key: string, sep: string, double?: string, single?: string, bare?: string) => {
      const quote = double !== undefined ? '"' : single !== undefined ? "'" : "";
      return secretValue(double ?? single ?? bare ?? "") ? `${key}${sep}${quote}[secret]${quote}` : all;
    });
}

export function protectedText(text: string) {
 const plain = text.normalize("NFKC").replace(/[\u200B-\u200D\uFEFF*`]/g, "");
 return redactSecrets(plain) !== plain || /[\w.+-]+@[\w-]+\.[\w.-]+/.test(plain);
}
