/** The value of a header that must occur at most once; `false` if duplicated. */
function single(
  rawHeaders: string[],
  name: string,
): string | undefined | false {
  let found: string | undefined;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] as string).toLowerCase() === name) {
      if (found !== undefined) return false;
      found = rawHeaders[i + 1] as string;
    }
  }
  return found;
}

/**
 * Design §4.4. `user` is the Basic username that auth has just verified.
 * Each indicator that is present must match, and one device indicator
 * (`X-Limit-D` or `topic`) must be present.
 */
export function identityMatches(
  payload: Record<string, unknown>,
  rawHeaders: string[],
  user: string,
  device: string,
): boolean {
  const limitU = single(rawHeaders, "x-limit-u");
  const limitD = single(rawHeaders, "x-limit-d");
  if (limitU === false || limitD === false) return false;
  if (limitU !== undefined && (limitU === "" || limitU !== user)) return false;
  if (limitD !== undefined && (limitD === "" || limitD !== device)) {
    return false;
  }
  let deviceIndicator = limitD !== undefined;
  if (Object.hasOwn(payload, "topic")) {
    deviceIndicator = true;
    const topic = payload.topic;
    if (typeof topic !== "string" || topic !== `owntracks/${user}/${device}`) {
      return false;
    }
  }
  return deviceIndicator;
}
