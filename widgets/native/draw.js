// Draws a widget of native parts where only a page can be shown (/web, and any other app that has MCP
// Apps): A2UI's own web renderer, in the client's colours, with the widget's shared state behind it.
import "@a2ui/lit";
import { renderMarkdown } from "@a2ui/markdown-it";
import { MessageProcessor } from "@a2ui/web_core";
import { basicCatalog, injectBasicCatalogStyles, setMarkdownRenderer } from "@a2ui/web_core/catalogs/basic/v1";

/** How long what is typed waits for more of it, before everybody else is told. */
const TYPING_MS = 250;

globalThis.drawParts = ({ name, components }) => {
  const { pi } = globalThis;
  // A2UI's openUrl. (It has a press behind it: the renderer sees to that.)
  globalThis.open = (url) => {
    pi.open(url).catch((error) => console.error(error.message));
    return null;
  };
  setMarkdownRenderer(renderMarkdown);
  injectBasicCatalogStyles();
  const processor = new MessageProcessor([basicCatalog], undefined, {
    unifiedOutbound: true,
    outboundListener: ({ action, error }) => {
      if (error !== undefined) console.error(error.message ?? error.code);
      if (action === undefined) return;
      flush();
      pi.send(`${action.userMessage ?? action.name}\n\n${JSON.stringify({ widget: name, event: action.name, ...action.context })}`).catch((failed) => console.error(failed.message));
    },
  });
  processor.processMessages([{ version: "1.0", createSurface: { surfaceId: "widget", catalogId: basicCatalog.id, components, dataModel: JSON.parse(JSON.stringify(pi.state)) } }]);
  const surface = processor.model.surfacesMap.get("widget");
  surface.onError.subscribe((error) => console.error(error.message ?? String(error)));

  // What a part changes is everybody's state; what others change comes back to the parts.
  const model = surface.dataModel;
  const set = model.set.bind(model);
  let typed = {};
  let timer;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const now = typed;
    typed = {};
    if (Object.keys(now).length > 0) pi.set(now).catch((error) => console.error(error.message));
  };
  model.set = (path, value, ...rest) => {
    set(path, value, ...rest);
    delete typed[path];
    typed[path] = value ?? null;
    timer ??= setTimeout(flush, TYPING_MS);
    return model;
  };
  pi.watch(() => {
    for (const [path, value] of pi.newer(model.get("/") ?? {}, typed)) set(path, value);
  });

  const element = document.createElement("a2ui-surface");
  element.surface = surface;
  document.querySelector("main").append(element);
};
