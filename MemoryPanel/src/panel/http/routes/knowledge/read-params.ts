import type { ReadToolParam } from '../../../kernel/ports/knowledge-client-port.js';

// Validate against the read-only catalog of this asset, which is fetched on each request.
// Both array parameters currently exposed by Knowledge are arrays of page or file names.
export function validReadParams(
  schema: Record<string, ReadToolParam>,
  params: unknown,
): params is Record<string, unknown> {
  if (!schema || !params || typeof params !== 'object' || Array.isArray(params)) return false;
  for (const [name, spec] of Object.entries(schema)) {
    if (spec.required && !Object.hasOwn(params, name)) return false;
  }
  return Object.entries(params).every(([name, value]) => {
    const spec = schema[name];
    if (!Object.hasOwn(schema, name) || !spec) return false;
    switch (spec.type) {
      case 'string':
        return typeof value === 'string' && (!spec.enum || spec.enum.includes(value));
      case 'integer':
        return Number.isSafeInteger(value);
      case 'boolean':
        return typeof value === 'boolean';
      case 'array':
        return Array.isArray(value) && value.every((item) => typeof item === 'string');
      default:
        return false;
    }
  });
}
