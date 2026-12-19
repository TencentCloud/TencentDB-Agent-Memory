// Shared by dataset validation and review, including reconstructed patch results.
const credential = /\b(?:sk-[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|xox[baprs]-\S+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.|bearer\s+\S+)|-----BEGIN .*PRIVATE KEY/i;
const assignment = /(?:^|[\W_])(?:api[ _-]?key|(?:access[ _-]?)?token|password|passwd|secret(?:[ _-](?:access[ _-])?key)?)["']?\s*[:=]\s*\S+/i;

export function containsSecret(text: string): boolean {
  const normalized = text.normalize("NFKC").replace(/\s+/g, " ");
  return credential.test(normalized) || assignment.test(normalized);
}
