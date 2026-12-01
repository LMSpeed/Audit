const families = [
  'claude',
  'deepseek',
  'gemini',
  'glm',
  'gpt',
  'kimi',
  'minimax',
  'qwen',
] as const;
export function inferModelFamily(model: string) {
  const value = model.trim().toLowerCase();
  return (
    families.find((family) => value.includes(family)) ??
    (value.startsWith('o1') || value.startsWith('o3') || value.startsWith('o4')
      ? 'gpt'
      : value.split(/[/:_-]/)[0] || 'unknown')
  );
}
function canonicalModelId(model: string) {
  return model
    .replace(/^(?:\[[^\]]+\]\s*)+/, '')
    .replace(/^.*\/\s*/, '')
    .replace(/^(?:[^\p{ASCII}\s]+[-_])+/u, '')
    .replace(/(?::[^:]+)+$/, '')
    .replace(
      /(?:-(?:no)?thinking(?:-(?:\d+|low|medium|high|max|auto))?|-(?:search|online|web|free)|-20(?:\d{6}|\d{2}-\d{2}-\d{2}))+$/,
      ''
    )
    .replace(/(?<=\d)\.(?=\d)/g, '-');
}

export function modelLooksCompatible(actual: string, expected: string) {
  const returned = actual.trim().toLowerCase();
  const requested = expected.trim().toLowerCase();
  if (!returned || !requested) return false;
  if (returned === requested) return true;
  const canonical = canonicalModelId(returned);
  return canonical.length > 0 && canonical === canonicalModelId(requested);
}
export function identityLooksCompatible(
  _text: string,
  _model: string
): boolean | null {
  return null;
}
export function expectedIdentityLabel(model: string) {
  return model;
}
