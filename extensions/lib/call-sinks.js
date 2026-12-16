// One mixer per voice worker. A key is the live task instance, not its session:
// the previous task can still be draining when the next one starts. Only the
// first holder mutes; only the last holder can restore. Never create a sink.
export function createCallMixer({ pulse, log }) {
  const servers = new Map();
  const warn = (action, error) => log(`agent-utils voice: ${action}: ${error?.message ?? error}`);

  function mixer(server) {
    const calls = new Map();
    const owned = new Map(); // exact sink name -> Pulse index at acquisition
    let wanted = new Set();
    let tail, unsubscribe, checking = false;
    function serial(work) {
      const done = (tail ?? Promise.resolve()).then(work).catch(error => warn("call mixer", error));
      tail = done;
      return done.finally(() => {
        if (tail === done && !calls.size && servers.get(server) === apply) servers.delete(server);
      });
    }
    function check(rows) {
      for (const [name, index] of owned) {
        if (!rows.some(row => row.name === name && row.index === index && row.mute === true)) owned.delete(name);
      }
    }
    // A manual unmute gives ownership back even if the operator later re-mutes.
    // Observe changes, never poll or reassert. Also check again at release.
    function changed(index) {
      if (checking || ![...owned.values()].includes(index)) return;
      checking = true;
      void serial(async () => {
        checking = false;
        if (owned.size) check(await pulse.list(server, "sinks"));
      });
    }
    async function update() {
      const next = new Set();
      for (const call of calls.values()) for (const name of call.muteSinks) next.add(name);
      for (const call of calls.values()) {
        next.delete(call.output);
        if (call.source?.endsWith(".monitor")) next.delete(call.source.slice(0, -8));
      }
      const added = [...next].filter(name => !wanted.has(name));
      wanted = next;
      if (!added.length && [...owned.keys()].every(name => next.has(name))) return;
      const rows = await pulse.list(server, "sinks");
      check(rows);
      const changes = [];
      for (const [name, index] of owned) {
        if (next.has(name)) continue;
        owned.delete(name);
        changes.push(pulse.setMute(server, index, false).catch(error => warn(`could not restore ${name}`, error)));
      }
      for (const name of added) {
        const row = rows.find(s => s.name === name);
        if (row?.mute !== false || !Number.isSafeInteger(row.index)) continue;
        changes.push(pulse.setMute(server, row.index, true).then(() => owned.set(name, row.index), error => warn(`could not mute ${name}`, error)));
      }
      await Promise.all(changes);
      if (owned.size && !unsubscribe) unsubscribe = pulse.watchSinks?.(server, changed);
    }
    const apply = (owner, options) => serial(async () => {
      if (!options) calls.delete(owner);
      else {
        let { output } = options;
        // Never guess which sink will carry speech, including Pulse's default.
        try {
          if (!output || output === "@DEFAULT_SINK@") output = await pulse.defaultSink(server);
          if (/^\d+$/.test(output)) output = (await pulse.list(server, "sinks")).find(row => String(row.index) === output)?.name;
        } catch (error) {
          warn("could not resolve speech sink", error);
          output = undefined;
        }
        if (output) calls.set(owner, { ...options, output });
        else calls.delete(owner);
      }
      try { await update(); }
      finally {
        if ((!calls.size || !owned.size) && unsubscribe) {
          unsubscribe();
          unsubscribe = undefined;
        }
      }
    });
    return apply;
  }

  return {
    async enter({ server, ...options }) {
      const owner = {};
      const apply = servers.get(server) ?? mixer(server);
      servers.set(server, apply);
      await apply(owner, options);
      let end;
      return {
        server,
        update: next => end ?? apply(owner, next),
        release: () => end ??= apply(owner, null),
      };
    },
  };
}
