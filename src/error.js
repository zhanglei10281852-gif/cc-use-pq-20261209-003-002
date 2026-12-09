export class TraceError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'TraceError';
    this.code = code;
  }
}

export function need(condition, code, message) {
  if (!condition) throw new TraceError(code, message);
}

export function contextualError(code, description, error) {
  if (error instanceof TraceError) return error;
  return new TraceError(code, description + ': ' + error.message, { cause: error });
}

export function whole(value, min, max, field, code = 'INPUT') {
  need(Number.isSafeInteger(value) && value >= min && value <= max, code,
    field + ' must be an integer between ' + min + ' and ' + max);
  return value;
}

export function identifier(value, field = 'identifier', code = 'INPUT') {
  need(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value),
    code, 'Invalid ' + field);
  return value;
}

export function exactKeys(value, fields, description, code = 'INPUT') {
  need(value !== null && typeof value === 'object' && !Array.isArray(value), code,
    description + ' must be an object');
  const keys = Object.keys(value).sort();
  const expected = [...fields].sort();
  need(keys.length === expected.length && keys.every((key, index) => key === expected[index]),
    code, 'Unexpected or missing fields in ' + description);
}
