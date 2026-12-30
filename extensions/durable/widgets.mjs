// Widgets that stay in view, for a pi-daemon profile with the widgets server (docs/widgets.md): `make` and
// `show` take `asks`, which makes a question of the widget, and `keep`. Behaviour: ../lib/open-widgets.js.
import { createWidgetTask, widgetWraps } from "../lib/open-widgets.js";

const task = createWidgetTask();
export const extension = { name: "agent-utils-widgets", tasks: [task], wraps: widgetWraps({ task }) };
