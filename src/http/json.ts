const JSON_RULE = /^application\/json(?:[ \t]*;[ \t]*charset=utf-8)?$/i;

/** The JSON rule of design §8. `undefined` (no header) is not JSON. */
export function isJsonContentType(value: string | undefined): boolean {
  return value !== undefined && JSON_RULE.test(value);
}

/** Fatal UTF-8 decode, JSON.parse, plain-object top level. Never throws. */
export function parseBody(bytes: Buffer): Record<string, unknown> | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Iterative walk (no recursion). The top-level value is depth 1, and every
 * nested object or array adds one level. Keys count across all objects; array
 * elements are not keys. Stops as soon as a limit is exceeded.
 */
export function withinLimits(
  value: unknown,
  maxDepth: number,
  maxKeys: number,
): boolean {
  if (typeof value !== "object" || value === null) return true;
  const stack: Array<{ node: object; depth: number }> = [
    { node: value, depth: 1 },
  ];
  let keys = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { node, depth } = item;
    if (depth > maxDepth) return false;
    let children: unknown[];
    if (Array.isArray(node)) {
      children = node;
    } else {
      const names = Object.keys(node);
      keys += names.length;
      if (keys > maxKeys) return false;
      children = names.map((name) => (node as Record<string, unknown>)[name]);
    }
    for (const child of children) {
      if (typeof child === "object" && child !== null) {
        if (depth >= maxDepth) return false;
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return true;
}
