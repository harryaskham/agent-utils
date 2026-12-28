// JSON merge patches (RFC 7386): how a widget's state is changed, by its page and by the agent.
// The page has these functions too: `server.mjs` writes this file into it.

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** `target` with `patch` in it: objects merge, `null` removes, anything else replaces. Neither is changed. */
export function applyPatch(target, patch) {
  if (!isObject(patch)) return patch;
  const next = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else Object.defineProperty(next, key, { value: applyPatch(next[key], value), enumerable: true, configurable: true, writable: true });
  }
  return next;
}

/** The patch that makes `before` into `after`, both objects; undefined when they are the same. */
export function patchOf(before, after) {
  const patch = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const from = before[key];
    const to = after[key];
    if (to === undefined || to === null) {
      if (from !== undefined) patch[key] = null;
    } else if (isObject(from) && isObject(to)) {
      const inner = patchOf(from, to);
      if (inner !== undefined) patch[key] = inner;
    } else if (JSON.stringify(from) !== JSON.stringify(to)) patch[key] = to;
  }
  return Object.keys(patch).length === 0 ? undefined : patch;
}
