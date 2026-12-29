// How a widget's state is changed, by its page and by the agent: JSON merge patches (RFC 7386), and values
// at paths. The page has these functions too: `server.mjs` writes them into it.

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

const keysOf = (path) => {
  if (path === "" || path === "/") return [];
  if (typeof path !== "string" || !path.startsWith("/")) throw new Error(`${JSON.stringify(path)} is not a path: one starts with /, as /items/0/done.`);
  return path.slice(1).split("/").map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
};
const pathOf = (keys) => keys.map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("") || "/";

/**
 * `target` with a value at each path (JSON Pointer): the way into a list, which a merge patch can only
 * replace whole. `null` removes, `-` is the end of a list. It is not changed itself.
 */
export function applySet(target, set) {
  let next = target;
  for (const [path, value] of Object.entries(set)) next = put(next, keysOf(path), value, path);
  return next;
}

function put(target, [key, ...rest], value, path) {
  if (key === undefined) {
    if (!isObject(value)) throw new Error("The whole state is an object.");
    return value;
  }
  if (Array.isArray(target)) {
    const index = key === "-" ? target.length : /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : -1;
    if (index < 0 || index > target.length) throw new Error(`There is no ${path}: its list has ${target.length}. - is the end of a list.`);
    if (value === null && rest.length === 0) return target.toSpliced(index, 1);
    return target.toSpliced(index, 1, rest.length === 0 ? value : put(target[index], rest, value, path));
  }
  if (target !== undefined && !isObject(target)) throw new Error(`There is no ${path}: what should hold it is ${JSON.stringify(target).slice(0, 40)}.`);
  const next = { ...target };
  if (value === null && rest.length === 0) delete next[key];
  else Object.defineProperty(next, key, { value: rest.length === 0 ? value : put(Object.hasOwn(next, key) ? next[key] : undefined, rest, value, path), enumerable: true, configurable: true, writable: true });
  return next;
}

/** A merge patch of `before` as values at paths. */
export function setOf(patch, before, keys = []) {
  return Object.assign({}, ...Object.entries(patch).map(([key, value]) => {
    const from = isObject(before) && Object.hasOwn(before, key) ? before[key] : undefined;
    return isObject(value) && isObject(from) ? setOf(value, from, [...keys, key]) : { [pathOf([...keys, key])]: isObject(value) ? applyPatch(undefined, value) : value };
  }));
}

/**
 * `set` on `before`, as everybody else applies it (A2UI's updateDataModel, which replaces and removes and
 * knows no more): the end of a list by its number, what is made on the way as one value, and a list
 * that lost an item whole.
 */
export function plainSet(before, set) {
  const plain = {};
  let state = before;
  for (const [path, value] of Object.entries(set)) {
    const next = put(state, keysOf(path), value, path);
    const keys = [];
    let from = state;
    for (const key of keysOf(path)) {
      if (Array.isArray(from) && value === null && keys.length === keysOf(path).length - 1) break;
      keys.push(Array.isArray(from) && key === "-" ? from.length : key);
      from = typeof from === "object" && from !== null && Object.hasOwn(from, keys.at(-1)) ? from[keys.at(-1)] : undefined;
      if (from === undefined) break;
    }
    const at = keys.reduce((held, key) => held?.[key], next);
    // (Set again further down: later than what was set there before.)
    delete plain[pathOf(keys)];
    plain[pathOf(keys)] = at === undefined ? null : at;
    state = next;
  }
  return { state, set: plain };
}
