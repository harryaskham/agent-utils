// A widget of native parts (A2UI 1.0): the short form an agent writes, made into the parts and the state
// that every client draws, or refused in words the agent can act on.
import { A2uiGenerator, CatalogConfig } from "@a2ui/agent";
import { MessageProcessor, NodeResolver } from "@a2ui/web_core";
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1";

export const VERSION = "1.0";
export const CATALOG = basicCatalog.id;
const MAX_ERRORS = 8;

const processor = new A2uiGenerator([new CatalogConfig(basicCatalog)]).createProcessor({ [VERSION]: { supportedCatalogIds: [CATALOG] } });
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const listOf = (value) => (Array.isArray(value) ? value : []);

/** What went wrong, once each. */
class Refused extends Error {
  constructor(errors) {
    super([...new Set(errors)].slice(0, MAX_ERRORS).map((each) => String(each).slice(0, 600)).join("\n"));
  }
}

/** The paths of the state that a value shows, wherever they are in it. */
function pathsIn(value, found = new Set()) {
  if (Array.isArray(value)) for (const each of value) pathsIn(each, found);
  else if (isObject(value)) {
    if (typeof value["@path"] === "string") found.add(value["@path"]);
    for (const each of Object.values(value)) pathsIn(each, found);
  }
  return found;
}

/**
 * A Button that sends a field's value is off until that field's checks pass. A2UI has a field's check
 * say what is wrong, and stop nothing: every model we tried took it to stop the Button, as a person would.
 */
function holdButtons(components) {
  const checks = new Map();
  for (const { component, value, "@checks": own } of components) {
    const path = component === "Button" ? undefined : value?.["@path"];
    // (A path without its slash is a key of a list's own item, and says nothing outside of it.)
    if (path?.startsWith("/") && listOf(own).length > 0) checks.set(path, [...(checks.get(path) ?? []), ...own]);
  }
  return components.map((each) => {
    if (each.component !== "Button") return each;
    // A check written for a field, without the value it checks, would check its own words here.
    const own = listOf(each["@checks"]).filter(({ condition }) => typeof condition?.args?.value !== "string");
    const sent = [...pathsIn(each.action?.event?.context)].flatMap((path) => checks.get(path) ?? []);
    const all = [...new Map([...own, ...sent].map((check) => [JSON.stringify(check), check])).values()];
    const { "@checks": _checks, ...rest } = each;
    return all.length === 0 ? rest : { ...rest, "@checks": all };
  });
}

/** The parts of a widget as they are with its state, and what is wrong with any of them. */
function resolve({ components, state }) {
  const errors = [];
  const renderer = new MessageProcessor([basicCatalog], undefined, { unifiedOutbound: true, outboundListener: ({ error }) => error && errors.push(error.message ?? error.code) });
  renderer.processMessages([surfaceOf({ id: "widget", components, state })]);
  const surface = [...renderer.model.surfacesMap.values()][0];
  if (surface === undefined) return { errors: errors.length > 0 ? errors : ["There is nothing to show."] };
  // (A pattern that is refused, a function given what it cannot take: known once it is worked out.)
  surface.onError.subscribe((error) => errors.push(error.message ?? String(error)));
  const seen = new Set();
  const look = (value) => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if ("componentId" in value && "props" in value) {
      if (value.isPlaceholder) errors.push(`${value.componentId} is used and not there.`);
      look(value.props.value);
    } else for (const each of Object.values(value)) look(each);
  };
  const root = new NodeResolver(surface).rootNode.value;
  if (root === undefined) errors.push("There is no root.");
  look(root);
  return { errors, root };
}

// (What is among a property's own, as an option's label, holds its value the same way.)
const shown = (value) => (value === undefined || value === null ? "" : isObject(value) && "value" in value ? shown(value.value) : typeof value === "object" ? JSON.stringify(value) : String(value));
/** One under the other: what is more than a line stands apart, or a table would take in what follows. */
const below = (all) => {
  const blocks = all.filter(Boolean);
  return blocks.map((block, index) => (index === 0 ? block : `${`${blocks[index - 1]}${block}`.includes("\n") ? "\n\n" : "\n"}${block}`)).join("");
};
// (A worked-out property holds its value, and the path it is written back to.)
const plain = (props) => Object.fromEntries(Object.entries(props ?? {}).map(([key, held]) => [key, isObject(held) && "value" in held && !isPart(held) ? held.value : held]));
const isPart = (value) => isObject(value) && "componentId" in value && "props" in value;
const partsIn = (value) => (isPart(value) ? [value] : Array.isArray(value) ? value.flatMap(partsIn) : isObject(value) ? Object.values(value).flatMap(partsIn) : []);

/** What a widget shows, in words: for the agent, and for where no part can be drawn. */
export function wordsOf({ components, state }) {
  const lines = [];
  const say = (part) => {
    const props = plain(part.props.value);
    const label = shown(props.label);
    const of = (value) => (label === "" ? value : `${label}: ${value}`);
    switch (part.type) {
      case "Text":
        return shown(props.text).replace(/^#+\s+/gm, "");
      case "Image":
      case "AudioPlayer":
        return shown(props.description);
      case "CheckBox":
        return `[${props.value === true ? "x" : " "}] ${label}`;
      case "ChoicePicker":
        return of(listOf(props.options).filter((option) => listOf(props.value).includes(option.value)).map((option) => shown(option.label)).join(", ") || "nothing chosen");
      case "TextField":
      case "Slider":
      case "DateTimeInput":
        return of(shown(props.value));
      case "Button":
        return `(${partsIn(props.child).map(say).join(" ")})`;
      case "Row": {
        // A name and its number, one under the other, are one thing here.
        const each = partsIn(props.children).map(say).filter(Boolean).map((words) => (words.split("\n").length > 2 ? words : words.replace("\n", " ")));
        return each.some((words) => words.includes("\n")) ? below(each) : each.join(" · ");
      }
      case "Tabs":
        return below(listOf(props.tabs).map((tab) => below([shown(tab.title), ...partsIn(tab.child).map(say)])));
      default:
        return below(partsIn(props).map(say));
    }
  };
  const { root } = resolve({ components, state });
  if (root !== undefined) lines.push(say(root));
  return lines.join("\n").trim();
}

/** What the parts may not be, though A2UI has it: `places` are where pictures and sounds may come from beside `data:`. */
function refusalsOf(root, places) {
  const errors = [];
  const seen = new Set();
  const look = (part) => {
    if (seen.has(part)) return;
    seen.add(part);
    const { url, posterUrl, variant, ...props } = plain(part.props.value);
    // What is typed is everybody's and the agent's, and kept: no place for a secret, whatever it looks like.
    if (part.type === "TextField" && variant === "obscured") errors.push(`${part.componentId}: a widget is no place for a secret. What is typed in it is kept in clear, and you and everybody who has it open see it.`);
    for (const address of [url, posterUrl]) {
      if (typeof address === "string" && address !== "" && !address.startsWith("data:") && !places.some((place) => address.startsWith(`${place}/`))) errors.push(`${part.componentId}: ${address.slice(0, 100)} is not loaded. Its address is data:, or one of ${places.join(", ")}.`);
    }
    partsIn(props).forEach(look);
  };
  look(root);
  return errors;
}

/** The parts and the first state of what an agent wrote. Throws with what is wrong. */
export function compile(source, { places = [] } = {}) {
  const text = source.replace(/<\/?a2ui>/g, "").replace(/^\s*surface\([^)]*\)\s*$/gm, "");
  if (!/^\s*root\s*=/m.test(text)) throw new Refused(["There is no root: the tree starts at `root = …`."]);
  let created;
  try {
    const messages = processor.parseResponse(`<a2ui>\nsurface("widget")\n${text}\n</a2ui>`).flatMap((part) => (part.type === "text" ? [] : part.a2ui));
    created = messages.find((message) => message.createSurface)?.createSurface;
  } catch (error) {
    throw new Refused([error.message]);
  }
  if (created?.components === undefined) throw new Refused(["There is nothing to show."]);
  const components = holdButtons(created.components);
  const state = created.dataModel ?? {};
  const { errors, root } = resolve({ components, state });
  if (errors.length === 0) errors.push(...refusalsOf(root, places));
  if (errors.length > 0) throw new Refused(errors);
  return { components, state };
}

/** The message that shows a widget. `shared`: how its state is kept the same for everybody who has it open. */
export const surfaceOf = ({ id, components, state, shared }) => ({
  version: VERSION,
  createSurface: { surfaceId: id, catalogId: CATALOG, components, dataModel: state, ...(shared === undefined ? {} : { metadata: { extensions: { agent_utils_shared: shared } } }) },
});
