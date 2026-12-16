// Who an input is from, as a module says it to the host (pi-daemon bd-535684).
import assert from "node:assert/strict";
import test from "node:test";

import { INPUT_ORIGINS, inputOrigin } from "../extensions/lib/input-origin.js";

test("an input no person typed is placed as a user entry that names AHP's origin for it", () => {
  assert.deepEqual(INPUT_ORIGINS, ["agent", "tool", "automation", "systemNotification"]);
  for (const kind of INPUT_ORIGINS) assert.deepEqual(inputOrigin(kind), { kind: "pi.user", data: { origin: { kind } } });
  // A person's input says nothing, and no origin is made up.
  for (const kind of ["user", "loop", "", undefined]) assert.throws(() => inputOrigin(kind), /input origin must be one of/);
});
