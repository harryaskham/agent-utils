// Notation the speech model still gets wrong on its own: shard positions that look like dates,
// evaluation task IDs that look like commits, all-digit commits, shared denominators and a few symbols.
// Each rule here earns its place on a test reading (test/tts-labels.test.js) that is misheard without it.
// Don't add to it for a single odd line: the model reads nearly everything else as well or better.


// Limit inheritance to one list of task results. In particular, another
// sentence can mention a commit with the same spelling as a task.
function inTaskList(before) {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  const label = [...line.matchAll(/(?:\b\d+\/\d+ (?:Chrome|LibreOffice Calc) \(`?\d+%`?(?: sweep!)?\):|\bLibreOffice Writer:|`multi_apps` tasks in a row|\bupstream `eval_error`|\bjust passed `[\w.-]+\/[a-f\d]{8}` \(`\d+(?:\.\d+)? s`, \d+ spans?\),)(?:\*\*)? /gi)].at(-1);
  return label && /^(?:\(?\*{0,2}`[a-f\d]{8}`(?: \([^()\n]{1,80}\)| in \d+st)?\*{0,2}, )*\(?\*{0,2}$/i.test(line.slice(label.index + label[0].length));
}

// Once a report names a task, a later mention of the same ID isn't a commit.
function literalReferences(text) {
  const refs = [];
  text.replace(/`([^`\n]+)`|\b(?:[a-fA-F\d]{2}:){5}[a-fA-F\d]{2}\b|(?<![\w./])\d{3,}(?:\/\d{3,}){2,}(?= runs\b)|\b(?:attempt\/outcome|note\/brief|chat\/eval|review\/target\/(?:empty-plan|WSC))\b/g, (span, name, at) => {
    if (!name) {
      refs.push(span);
      return "literal";
    }
    // A route parameter is an identifier, not prose. Preserve its
    // underscores, braces and slashes, including repeated parameters.
    const route = name.match(/^(?:(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS) )?(\/[\w./-]*\{\w+\}[\w./{}-]*)$/);
    const pipelineJob = /^\d{3,5}\/\d{7,}$/.test(name)
      && (/`b\d+` \($/.test(text.slice(0, at)) || /^ \(`b\d+`\)/.test(text.slice(at + span.length)));
    const timedPath = /^\/?(?:[\w.-]+\/)+(?:PT\d+M|\d+m)(?:\/[\w./-]+)?$/.test(name);
    const stopList = /^review(?:=\d+\/target=\d+\/empty=\d+|\/target\/(?:empty-plan|WSC))$/.test(name);
    const reportedDate = /^\d{1,2}\/\d{1,2}$/.test(name) && /\b(?:report on|date[:]?|due by) $/i.test(text.slice(0, at));
    if (/^(?:[a-f\d]{2}:){5}[a-f\d]{2}$/i.test(name) || route || pipelineJob || timedPath || stopList || reportedDate || /^[\w.]+\._\w+\/[\w./-]+$/.test(name) || /^[\w.-]+-\d+\/\d+$/.test(name) || (/^\d{3,}(?:\/\d{3,}){2,}$/.test(name) && /^ runs\b/.test(text.slice(at + span.length)))) {
      refs.push(route?.[1] ?? name);
    }
    if (/^[a-f\d]{8}$/i.test(name)) {
      const before = text.slice(0, at);
      const after = text.slice(at + span.length);
      if (!(/^\s*\(\d+ steps?\)/.test(after) && !/\b(?:commit|revision|merged as) $/i.test(before))
        && !inTaskList(before)
        && !/(?:\bThunderbird(?:\*\*)? \(|\bfirst-ever pass on |`Choose an action` \((?:`[a-f\d]{8}` `0\.\d+`, )*)$/i.test(before)
        && !/\b(?:active VLC video playback |typing\/launch in (?:`[a-f\d]{8}`\/)?)$/i.test(before)
        && !/\b\d+\/\d+ `libreoffice_calc`(?:\*\*)?: (?:`[a-f\d]{8}` \+ )?$/i.test(before)
        && !/(?:`?\bnext-turn`? note \(|\bthread |\bunblocked `[\w.-]+\/[\w.-]+` \()$/i.test(before)) return span;
    } else if (!/^(?:(?:[\w.-]+\/)+\*\*|[\w.-]+\/(?:\{[a-f\d]{8}(?:, *[a-f\d]{8})+\}|[a-f\d]{8})|(?:libreoffice_\w+|multi_apps|vs_code)-[a-f\d]{8}|[a-f\d]{8}…[a-f\d]{4}|[\w.-]+\.py:[A-Za-z_]\w*|\*\.[\w-]+|[\w.-]+[-_]\*)$/i.test(name)) return span;
    refs.push(name);
  });
  return refs;
}

// Numeric Git abbreviations need an explicit cue. Check each occurrence:
// a revision counter can have the very same digits as a mapped commit.
// Numeric main tips overlap CI run numbers. Require a branch, merge,
// PR or mixed-revision cue and a matching right edge. Never classify
// every copy of an ID just because one occurrence is a revision.
function numericMain(before, after) {
  const prior = before.match(/`([a-f\d]{7,40})`? → (?:\*\*)?`?$/i)?.[1];
  const next = after.match(/^\d+` → (?:\*\*)?`([a-f\d]{7,40})`/i)?.[1];
  const mixed = id => id && /\d/.test(id) && /[a-f]/i.test(id);

  if (mixed(prior) && /^\d+`(?:\*\*)? pair\b/i.test(after)) return true;

  if (mixed(next) && (/\bmain`? move(?:d)? `$/i.test(before)
    || (/\b(?:checked |\d+-step |main pair \(`[\w.-]+`, )`$/i.test(before)
      && /^\d+` → (?:\*\*)?`[a-f\d]+`(?:\*\*)? (?:\((?:PR `#|`\d+` commits?)|for `#)/i.test(after)))) return true;
  if (/\bmain`? (?:moved to|at) `$/i.test(before) && /^\d+`(?:[.,;]|$| with (?:\d+|one|two|three) (?:[\w-]+ ){0,3}merges?\b)/i.test(after)) return true;

  if (/\bmov(?:ed|ing) main to `$/i.test(before)
    && (/^\d+` with (?:\*\*)?\d+ new conflicts?\b/i.test(after)
      || (/#\d+`\) mov(?:ed|ing) main to `$/i.test(before) && /^\d+`(?:[.,;]|$)/.test(after)))) return true;
  if (/\bpass \(`$/i.test(before) && /^\d+` paired `\d+\/\d+ EQUAL`/i.test(after)) return true;
  if (/\bmain (?:build )?`\d+` on `$/i.test(before) && /^\d+` (?:`(?:inProgress|succeeded|failed)`|also succeeded\b)/i.test(after)) return true;
  if (/\bmain `$/i.test(before) && /^\d+`(?:; no newer \d+ queued\b|; runtime (?:deploy|`?\d{8}\.\d+`? rolling)\b| \(\+\d+, none in )/i.test(after)) return true;

}

function markedCommit(text, offset) {
  const before = text.slice(0, offset);
  const after = text.slice(offset);
  if (numericMain(before, after)) return true;
  if (/\b(?:shipped as|local patch|landed on `?[\w.-]+`? at|merged (?:in)?to `?[\w.-]+`? at|commit) `$/i.test(before)) return true;

  if (/(?:^|[\s*])#\d+(?:\*\*)? (?:has |is |was )?(?:now |also )?merged(?: too| as well| now)?(?:\*\*)? \(`$/i.test(before) && /^(?!20\d{6}`)\d+`\)/.test(after)) return true;

  if (/(?:\bmerged #\d+|(?:\bPR |`U\d+` )`#\d+`) \(`$/i.test(before)
    && /^\d+`, (?:`SX-[A-Z]\d+`(?: `bd-[a-f\d]+`)?\)|`bd-[a-f\d]+`\) merged\b)/.test(after)) return true;

  if (/\bmerged (?:\*\*)?PR #\d+(?:\*\*)? \(`$/i.test(before) && /^\d+`, [A-Za-z]/.test(after)) return true;

  if (/\bsame `$/i.test(before) && /^\d+` \(`#\d+`, `\.pipelines\//i.test(after)) return true;
  if (/\btelepath-batch-\d+`, SHA `$/i.test(before) && /^\d+`, no-bump\)/.test(after)) return true;
  if (/\b(?:independent run|tests passed(?:\*\*)? independently) on #\d+ \(`$/i.test(before) && /^\d+`\)(?:[.,;]|$)/.test(after)) return true;
  if (/\bintegrated [\w-]+ `bd-[\w-]+` \(`$/i.test(before) && /^\d+`, /.test(after)) return true;

  if (/\balongside held patch `$/i.test(before) && /^\d+` eliminating\b/i.test(after)) return true;
  // A quoted feature or a leading revision corroborated by a test run
  // or release validation. Don't shorten a thread or a raw batch number.
  if (/\boptimi[sz]ed (?:\*\*)?(?:“[^”\r\n]{1,120}”|"[^"\r\n]{1,120}")(?:\*\*)? in `$/i.test(before)
    && /^\d+`[.!]/.test(after)) return true;
  if (/^(?:: )?`$/.test(before)
    && /^\d+` (?:passed (?:\*\*)?[\d,]+\/[\d,]+ (?:offline |online |isolated )?[\w.-]+ tests\b|is included in batch \d+\. (?:Combined )?release validation\b)/i.test(after)) return true;
  // Release reports can identify a patch by the feature it changed or by
  // its integration into a named batch. A number of records isn't a patch.
  if (/\bimproved (?:[\w-]+ ){0,5}(?:reading|handling|recognition|routing) in `$/i.test(before)
    && /^\d+`[.!]/.test(after)) return true;
  if (/\brelease owner is integrating `$/i.test(before)
    && /^\d+` into batch \d+ for (?:combined )?validation\b/i.test(after)) return true;
  if (/\b`?bd-[a-f\d]+`?(?:\*\*)? \(`$/i.test(before)
    && /^\d+`, [^()\r\n]{1,256}\) (?:(?:cleanly )?into|for) `[\w.-]+-batch-\d+`/i.test(after)) return true;
  // The revision precedes the build job. Never use the job number,
  // sample count or the batch suffix itself as a commit.
  if (/`[\w.-]+-batch-\d+`(?:\*\*)? \(`$/i.test(before)
    && /^\d+`(?:, job `b\d+` — \d+ (?:consolidated )?commits?[:)]|(?::|\) alongside) `bd-[a-f\d]+`)/i.test(after)) return true;
  if (/\bcheck off `$/i.test(before) && /^\d+` for all \d+ (?:[\w-]+ ){0,3}commits?\b/i.test(after)) return true;
  if (/`[a-f\d]{7,40}` \(`#\d+`, `[^`\n]+`\) in batch `$/i.test(before) && /^\d+`:/.test(after)) return true;
  if (/\blocal patch \*\*`$/i.test(before) && /^\d+`\*\*(?:[.,;]|$| with | would have eliminated | \()/i.test(after)) return true;
  if (/\beliminated by held patch `$/i.test(before) && /^\d+`(?:[.,;)]|$)/.test(after)) return true;

  // A verification summary leads with a revision followed by a scored
  // script run. "Verified" alone can just as easily precede a count.
  if (/\b(?:verified|checked) `$/i.test(before)
    && /^\d+` \((?:\*\*)?\d+\/\d+(?:\*\*)? on `[\w.-]+\.(?:c?js|mjs|py|sh)`/i.test(after)) return true;
  // A parenthesized revision must have a source cue, not just a number of
  // tests or cases. Keep the match on the same line and require the closing
  // parenthesis so counts with units never qualify.
  // "The main run for this commit (5481813)" gives the run.
  if (/^\d+`\)/.test(after) && ((/\bcommit \(`$/i.test(before) && !/ run for this commit \(`$/i.test(before))
    || /(?:^|[ \t])`?#\d+`? reached (?:\*\*)?[\d,]+(?:\*\*)? tests \(`$/i.test(before)
    || /\b[\w.-]+-v\d+(?:\.\d+)* [\w-]+ \([\d,]+ cases, `$/i.test(before)
    || (/\b[\w.-]+-v\d+(?:\.\d+)* · [\w-]+(?:\*\*)? \(`$/i.test(before) && /^\d+`\)[ \t]*\|/.test(after)))) return true;
  if (/\bhits on [\w.-]+-v\d+(?:\.\d+)* [\w-]+(?:\*\*)? at `$/i.test(before)) return true;
  if (/\breproducer to the [\w-]+ board in `$/i.test(before) && /^\d+`[.!]/.test(after)) return true;

  // A release handoff can identify contributors by role rather than
  // possessive. Require the batch plus a PR, a bead or an explicit pairing.
  if (/\bsent `$/i.test(before) && /^\d+` for batch \d+(?:, separate from #\d+\b|\. Passed [\d,]+ [\w.-]+ tests\b)/i.test(after)) return true;
  // A failure report can identify two affected revisions and then refer
  // to the attempted fix again. A bare "in <number>" is not a revision.
  if (/^\d+` `bd-[a-f\d]+`/i.test(after)
    && /\b[\w.-]+-batch-\d+` \((?:[^\n]{0,768} \+ )?(?:[\w.-]+ )?`$/i.test(before)) return true;
  if (/\balongside (?:`[a-f\d]{7,40}` \+ )?(?:[\w.-]+ )?`$/i.test(before)
    && /^\d+`(?: \+ (?:[\w.-]+ )?`[a-f\d]{7,40}`)? for `[\w.-]+-batch-\d+`/i.test(after)) return true;
  if (/\b(?:confirmed: (?:both )?|commits )(?:`[a-f\d]{7,40}` and )?`$/i.test(before)
    && /^\d+`(?: and `[a-f\d]{7,40}`)? (?:is|are) (?:queued for (?:\*\*)?[\w.-]+ batch \d+\b|with the release owner\b)/i.test(after)) return true;
  // Queued contributions: require a bead or a neighbouring mixed hash,
  // not just a possessive, an eight-digit counter or the word "alongside".
  // A release batch can put the hash after its name or after a queued patch.
  if (/^\d+`\)/.test(after) && /\bstaging `[\w.-]+-batch-\d+` \(`$/i.test(before)) return true;

  if (/\bqueued(?: for `[\w.-]+-batch-\d+`:(?:\*\*)?)? `?[\w.-]+`?['’]s `$/i.test(before)) return /^\d+` \(`?bd-[a-f0-9]+\b/i.test(after);
  const isHash = id => id && /[a-f]/i.test(id) && /\d/.test(id);
  if (/\balongside [\w.-]+['’]s `$/i.test(before)) {
    return isHash(after.match(/^\d+` and [\w.-]+['’]s `([a-f0-9]{7,40})`/i)?.[1]);
  }
}

function numericPrefix(id) {
  const digits = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  return [...id.slice(0, 4)].map(n => digits[n] ?? n.toUpperCase()).join(" ");
}

// Line and issue references often omit the repeated prefix (“lines 1569–71”, “#4906–08”).
// Give the editor and the value check the same full endpoints, without
// guessing at descending ranges, rollovers, paths or release numbers.
function expandReferenceSpans(text) {
  return text.replace(/(\blines?[ \t]+\(?`?|(?<![\w./])#)([1-9]\d{1,8})–(\d{1,8})\b(?!\.\d|\/)/gi,
    (span, label, start, end) => {
      if (end.length >= start.length || end <= start.slice(-end.length)) return span;
      return label + start + " to " + start.slice(0, -end.length) + end;
    });
}

// Score and shard shorthand often looks like dates or two independent
// measurements. Expand only when a label or adjacent result identifies it.
function evaluationLabels(text) {
  const tally = (span, part, total) => +total > 0 && +part <= +total ? part + " of " + total : span;
  // A pipeline/build pair (649/5434624) can have a job label too.
  const shard = (span, part, total) => total.length < 7 && +part > 0 && +part <= +total ? "shard " + part + " of " + total : span;

  // Two separately marked ranges can share a shard count. Never carry
  // that denominator into a mismatched range or a file name.
  text = text.replace(/\b(?:mod-([1-9]\d{0,5})|[1-9]\d*-task) shards `\d+\/(\d+)(?:\.\.\d+\/\d+)?`(?: & `\d+\/\d+(?:\.\.\d+\/\d+)?`)+/g, (list, modulus, first) => {
    const total = modulus || first;
    return list.replace(/`([1-9]\d*)\/(\d+)\.\.([1-9]\d*)\/(\d+)`/g, (span, a, n, b, m) =>
      n === total && m === n && +a <= +b && +b <= +n ? a + " of " + n + " through " + b + " of " + n : span)
      .replace(/`([1-9]\d*)\/(\d+)`/g, (span, a, n) => n === total && +a <= +n ? a + " of " + n : span).replaceAll(" & ", " and ");
  });
  if (/\b(?:HAB|HealthAdminBench) /.test(text)) {
    text = text.replace(/(?<=\b(?:ready|waiting|clear|scheduled) for (?:HAB|HealthAdminBench) )`?([1-9]\d*)\/([1-9]\d?)`?(?![\w/])/g, shard);
  }
  // The marked items in a shard series share a denominator. A nearby
  // date or an unrelated pipeline job is not part of the series.
  if (/\b(?:shards?|HAB|allowlisted (?:mid-series )?prune)\b/i.test(text)) {
    text = text.replace(/`([1-9]\d*)\/([1-9]\d{0,5})`/g, (span, part, total, at, source) => {
      const left = source.slice(Math.max(0, at - 360), at);
      const right = source.slice(at + span.length);
      const prev = left.match(/(?:approved running (?:`\d+\/\d+`, ){0,12}`\d+\/(\d+)`(?:, | \(and )|(?:pause after|cleared|Shards) `\d+\/(\d+)`(?: or | and | \([^()\n]{1,120}\) for ))$/);
      if ((prev && (prev[1] || prev[2]) === total)
        || /\b(?:cleared|pause after|prune (?:allowlisted archives after|after|before|prior to)|free (?:check|measurement|reading) after|approved running|unstarted) $/i.test(left)
        || /^(?: watcher active\b|: (?:\*\*)?\d+\/\d+ graded\b)/.test(right)) return shard(span, part, total);
      return span;
    });
  }
  if (/\| *(?:Median duration change|Adjustment|Preferred new model|Exact nights|All sources|Passes|Acted \/ Steps|Review \/ Target \/ Empty \/ WSC stops) *\|/i.test(text)) {
    let columns;
    text = text.split("\n").map(line => {
      const cells = line.split("|");
      if (!columns) columns = cells.map(cell => cell.trim().toLowerCase().replace(/^\[omit busiest source\]\(.*\)$/, "omit busiest source"));
      return cells.map((cell, i) => {
        switch (columns[i]) {
          case "preferred new model": case "exact nights": case "all sources": case "omit busiest source":
            return cell.replace(/(?<=^ *(?:\*\*)?)(\d+)\/(\d+)(?=(?:\*\*)? *$)/, tally);
          default: return cell;
        }
      }).join("|");
    }).join("\n");
  }
  return text
    .replace(/(`[a-f\d]{8}` in )(\d+)st\b/gi, (span, label, n, i, source) =>
      inTaskList(source.slice(0, i)) ? label + n + (n === "1" ? " step" : " steps") : span)
    .replace(/(?<![\w./])(\d+)\/(\d+)(?= skills already have\b| executable `multi_apps` passed\b)/g, tally)
    .replace(/`(\d+)\/(\d+)`(?= passes(?: incl\.|[;,.)]|$)| isl [12]\b)/gm, tally)
    .replace(/(?<=\b(?:read-only (?:guest readout of )?|guest readout \+ |verified(?: the)? |cross-checked ))`(\d+)\/(\d+)`(?='s `summary\.json`| (?:guest (?:metrics|readout)|readout|teardown clean|launch)\b)/gi, shard)
    .replace(/(?<!\bshard )`(\d+)\/(\d+)`(?= (?:\(`\d{6}z`\) underway|cleared \(`\d\d:\d\dZ`|completed `\d+\/\d+` graded|running\)))/gi,
      (span, a, n) => /\bHAB |guest readout\b/.test(text) ? shard(span, a, n) : span)
    .replace(/(?<=`[a-f\d]{8}`(?:\*\*)? )(\d+)st(?= PASS\b)/gi, (_, n) => n + (n === "1" ? " step" : " steps"))
    .replace(/(?<![\w./])(\d+)\/(\d+)(?= (?:exec )?(?:Calc|Chrome|VLC|OS|`multi_apps`|VS Code|Thunderbird|LibreOffice Calc) \(`?\d+%`?(?: sweep!)?\))/g, tally)
    .replace(/\b(\d+)\/(\d+)(?= `libreoffice_calc`(?:\*\*)?: `[a-f\d]{8}` \+ `[a-f\d]{8}`)/g, tally)
    .replace(/(?<=\b(?:teardown check and CLEAR|issued `CLOUD CLEAR ONLY`) for )`(\d+)\/(\d+)`/g, shard)
    .replace(/`(\d+)\/(\d+)`(?= hit `synth-desktop`(?:'s enabled `\d\d:\d\d UTC`)? auto-shutdown\b)/g, shard)
    .replace(/(?<=\blaunch Shard )`(\d+)\/(\d+)`/g, tally)
    .replace(/\bpre-`([1-9]\d*)\/([1-9]\d{0,5})` read-only `C:` check\b/g,
      (span, part, total) => +part <= +total ? "read-only `C:` check before shard " + part + " of " + total : span)
    .replace(/\b(valid) `(\d+) → (\d+)\/(\d+)`/gi, (span, label, a, b, n) =>
      +n && +a <= +n && +b <= +n ? label + " " + a + " of " + n + " to " + b + " of " + n : span)
    .replace(/\bbuilds \(load `(\d+(?:\.\d+)?)\/([1-9]\d*)`\)/g, "builds (load $1 on $2 CPUs)")
    .replace(/\bTasks `(\d+)\.\.(\d+)`/g, "Tasks $1 through $2")
    .replace(/(?<!\bshard )`([1-9]\d*)\/([1-9]\d{0,5})`(?= guest (?:cleanup|recovery)\b| durable attempt\/outcome\b|, will run the read-only `C:` free check\b)/gi, shard)
    .replace(/(?<=\b(?:durable guest record for|classify) )`(\d+)\/(\d+)`(?=:| Task )/gi, shard)
    .replace(/\bmid-`([1-9]\d*)\/([1-9]\d{0,5})`(?= \(`\d{6}z`;)/g,
      (span, a, n) => +a <= +n ? "during " + shard(span, a, n) : span)
    .replace(/`(\d+\.\d+)\/(\d+\.\d+)`(?= points\b| \(`?\d+(?:\.\d+)?%`? weighted\b)/gi, tally)
    .replace(/(?<=\bstanding by for )`(\d+)\/(\d+)`(?= \(`b\d+`\))/gi, shard)
    .replace(/(?<=\b(?:Evals (?:proceeding to|launching)|Services CLEAR for|CLEAR to launch) )`(\d+)\/(\d+)`(?=[).,;]|$)/gi, shard)
    .replace(/(?<=`b\d+` \()`(\d+)\/(\d+)`(?=\))/g, shard)
    .replace(/(?<!\bshard )`(\d+)\/(\d+)`(?= \(`hab-[\w-]+`| also shows `no_executor`| \+ `\d+\/\d+-tail)/gi, shard)
    .replace(/(?<=\bHAB )([1-9]\d*)\/([1-9]\d{0,5})-tail\b/g,
      (span, a, n) => +a <= +n ? shard(span, a, n) + " tail" : span)
    .replace(/(?<=\b(?:HAB|HealthAdminBench) )`?(\d+)\/(\d+)`?(?=(?:\*\*)?(?::| finished\b)| retry\b| independently verified\b| running\b| is (?:still )?running\b| passed independent teardown verification\b| & Main\/CI\b| is underway\b| is active\b| graded\b| cross-checked\b| read-only guest readout\b| produced the comparison['’]s first\b| (?:was )?interrupted\b| cleared for\b| → mid-series prune\b| \(`\d{6}z`\) guest cleanup\b)/g, shard)
    .replace(/(?<=\bHAB shard \d+ of \d+ (?:tail )?(?:independently verified\. (?:Teardown )?CLEAR sent for|cleared for) )`?(\d+)\/(\d+)`?(?![\w/-])/g, shard);
}

// Marked CLI options are names, not negative values. A generated choice
// handle following its label is opaque, not another "choice" or a quantity.
// Only collapse a complete standalone handle, never a path component.
function speechLabels(text) {
  text = evaluationLabels(text)
    .replace(/(?<![\w./-])(720|1080|2160)p(24|25|30|50|60)\b(?![/-]|\.\w)/g, "$1p at $2 frames per second");
  if (text.includes("complete song, ") && text.includes(" frames per second")) {
    const elapsed = (m, s) => [
      +m && m + (+m === 1 ? " minute" : " minutes"), +s && +s + (+s === 1 ? " second" : " seconds"),
    ].filter(Boolean).join(" ") || "0 seconds";
    text = text.replace(/\bStart at (\d+):([0-5]\d) and keep\b/g, (_, m, s) => "Start at " + elapsed(m, s) + " and keep")
      .replace(/\bWatch (\d+):([0-5]\d)–(\d+):([0-5]\d) for ([^.!?\n]{1,100}), then (\d+):([0-5]\d) for\b/g,
        (_, a, b, c, d, why, e, f) => "Watch " + elapsed(a, b) + " to " + elapsed(c, d) + " for " + why + ", then " + elapsed(e, f) + " for");
  }
  if (text.includes("HAB shard ")) {
    text = text.replace(/(?<=\bissued CLEAR to Evals for )([1-9]\d*)\/([1-9]\d{0,5})(?![\w/])/g,
      (span, a, n) => +a <= +n ? "shard " + a + " of " + n : span);
    text = text.replace(/(?<=\bEvals before )(\d+)\/(\d+)(?= continues\b)/g, (span, a, n) =>
      +a > 0 && +a <= +n && n.length < 7 ? "shard " + a + " of " + n : span);

  }
  text = text
    .replace(/(?<=voices and )890M(?= settings\b)|(?<=The )890M(?= is free for the trial\b)/g, "890 M")
    .replace(/\bfor `(\d+)v(\d+)–(\d+)`, up to /g, "for track $1 versions $2 to $3, up to ")
    .replace(/`(\.\d{3,})` \(`(\d+)–(\d+)`\)/g, "$1 (lines $2 to $3)")
    .replace(/`(\.\d{3,})` \(`(\d+)–(\d+)`: `#/g, "$1 (lines $2 to $3: `#")
    .replace(/\blistening reports for (\d+)p(\d+) and (\d+)v(\d+)–(\d+)\b/g, "listening reports for track $1 pilot $2 and track $3 versions $4 to $5")
    .replace(/(?<=\btracks? \d+(?:['’]s)? |\blistening claims for )v(\d+)–(\d+)\b(?!\/)/gi, "versions $1 to $2");
  if (text.includes("EV2 rollout")) {
    text = text.replace(/`(20\d\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])`(?= HMS EV2 rollout | `\d{7}` is awaiting approval)/g,
      (_, year, month, day) => day + " " + "January February March April May June July August September October November December".split(" ")[+month - 1] + " " + year);
  }

  // The preobserve QA harness prints calls and sends for each gate
  // state. In particular "during 1/0" is not a pass rate.
  text = text.replace(/`valid \d+\/\d+, closed \d+\/\d+, reopened \d+\/\d+, during \d+\/\d+, new speech \d+\/\d+, clear \d+\/\d+`/g,
    span => span.slice(1, -1).replace(/(\d+)\/(\d+)/g,
      (_, calls, sent) => calls + (calls === "1" ? " call, " : " calls, ") + sent + " sent"));

  text = text.replace(/`(window state changed)\.`(?=,| (?:tasks|stops)\b)/gi, "`$1`");
  // Keep the ratio's two terms together and distinguish the change from
  // the division. Expand compact UTC stamps only in standalone code spans.
  text = text.replace(/\b(gear ratio from) (\d+)\/([1-9]\d*) to (\d+)\/([1-9]\d*)\b(?![/.]\d|\/)/gi,
    "$1 $2 over $3 to $4 over $5")
    .replace(/`([01]\d|2[0-3])([0-5]\d)([0-5]\d)[zZ]`/g, "$1:$2:$3 UTC");
  // Strip complete CI metadata fields, not arbitrary long values or
  // the user-facing PR numbers, check names and test counts around them.
  text = text
    .replace(/(?<!,) run `\d{10,}` job `\d{10,}`(?=; log `\/)/gi, "")
    .replace(/\b(job) \(run `\d{10,}`, /gi, "$1 (")
    .replace(/, run `\d{10,}` job `\d{10,}`(?=; log )/gi, "");
  // Give both editors the same unambiguous units. A quote after a
  // fraction can also close a quotation; only expand hardware sizes.
  text = text.replace(/(?<![\w./"“])1\/4"-20\b(?!\/)/g, "1/4 inch, 20 threads per inch")
    .replace(/(?<![\w./"“])(1\/4|3\/8)"(?= (?:[+&]|base\b|grid\b|bridge\b|\([£$€])|, desk\b)/g, "$1 inch")
    .replace(/(?<![\w./])(\d+(?:\.\d+)?)×(\d+(?:\.\d+)?)×(\d+(?:\.\d+)?) *(mm|cm|inches)\b(?!\/)/g, "$1 by $2 by $3 $4")
    .replace(/\bfull suite passed (\d{1,3}(?:,\d{3})+)\/0\b(?!\/)/gi, "full suite passed, $1 tests run, 0 failures")
    .replace(/(?<![\w/])`?Fn ←`?\/`?→`?(?![\w/])/g, "Fn plus left arrow or Fn plus right arrow")
    .replace(/(?<![\w/])(?:`←`\/`→`|`←\/→`|←\/→)(?![\w/])/g, "left arrow or right arrow")
    .replace(/(?<![\w/])(?:`Alt\+\[`\/`\]`|`Alt\+\[\/\]`|Alt\+\[\/\])(?![\w/])/g,
      "Alt plus left bracket or Alt plus right bracket");

  // Keep each pipeline/build reference together, including linked labels.
  text = text.replace(/(\b(?:scheduled|pin-matched|resourceTrigger`?) (?:\*\*)?[`\[]?)(\d{3,5}) *\/ *(\d{7,})\b(?![/.]\d|\/)/gi, "$1$2 slash $3")
    // Both parts name one run: never "478 and 5480764".
    // "6/18-tail" is a shard, not a date.
    .replace(/(^|(?<!\bshards?)[\s(])([1-9]\d?)\/([1-9]\d?)-tail(?=[\s.,;:)]|$)/gi, (span, lead, n, total) => +n <= +total ? lead + n + " of " + total + " tail" : span)
    // The voice garbles key symbols and skips a lone ⌥.
    .replace(/([⌃⌥⇧⌘]+)([ +]?)(?=(\w|[←→↑↓↩⏎⌫⎋⇥])?)/g, (_, keys, gap, key) =>
      [...keys].map(k => ({ "⌃": "Control", "⌥": "Option", "⇧": "Shift", "⌘": "Command" })[k]).join(" ") + (key ? " " : gap))
    .replace(/(\d*)([⅓⅔¼½¾⅛⅜⅝⅞])/g, (_, whole, part) => (whole && whole + " and ") + ({ "⅓": "one third", "⅔": "two thirds", "¼": "a quarter",
      "½": "a half", "¾": "three quarters", "⅛": "an eighth", "⅜": "three eighths", "⅝": "five eighths", "⅞": "seven eighths" })[part])
    // The voice reads a tick as "check mark button", and the editor can
    // read an empty cell as "dash".
    .replace(/^([ \t]*(?:[-*] |\d+[.)] )?(?:\*\*)?)✅\uFE0F? +(?=\S)/gm, "$1")
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, row => row.replace(/(?<=\|)[ \t]*(?:([–—])|(✅)\uFE0F?|(❌)\uFE0F?)[ \t]*(?=\|)/g,
      (_, dash, yes) => dash ? " no data " : yes ? " yes " : " no ").replace(/(?<=\|[ \t]*)✅\uFE0F? +(?=\S)/g, ""))
    .replace(/(\b(?:deploy(?:ment)?|build|run|pipeline),? \(?)`(\d{3,5})\/(\d{7,})`/gi, "$1$2 slash $3")
    .replace(/(?<![/.-])\b(?:A–Z|a–z)\b(?![/-]|\.\w)/g, span => span.replace("–", " to "))
    // "Falls from 789/344 to 203/137" is a value for each seed, not a score.
    .replace(/(?<![\w/.-])(\d{1,6})\/(\d{1,6}) to (\d{1,6})\/(\d{1,6})(?![\w/-]|\.\d)/g, (span, a, b, c, d) =>
      (+a > +b || +c > +d) && (/\b(?:both|each) seeds?\b/.test(text) || [a, b, c, d].some(n => n.length > 2)) ? a + " and " + b + " to " + c + " and " + d : span)
    // Four characters identify an Outbox draft, as they do a commit.
    .replace(/(\bdrafts? (?:\*\*)?)?(?:`ob_([a-z\d]{8})`|(?<![\w`/.=-])ob_([a-z\d]{8})(?![\w`/-]|\.\w))(?: r(\d{1,3})\b)?/gi, (span, noun, code, bare, revision) =>
      /\d/.test(code ?? bare) || /outbox/i.test(text) ? (noun ?? "draft ") + numericPrefix(code ?? bare) + (revision ? " revision " + revision : "") : span);
  // Read a counted HTTP route's status as a response, not elapsed seconds.
  text = text
    .replace(/\b(API) ([45]\d\d)s\b(?= (?:to finish|per loop|elapsed\b))/gi, "$1 $2 seconds")
    .replace(/(?<=\bobserved |\btransient )([45]\d\d)s\b(?= (?:per loop\b|to finish\b|duration\b|elapsed\b))/gi, "$1 seconds")
    // "Some 404s", "no 403s or 429s" and "the brief 404s" count responses.
    // A bare "404s" after a verb or a colon can still be a duration.
    .replace(/\b(?:some|any|no|one|two|three|four|five|six|seven|eight|nine|ten|several|few|these|those|the|more|fewer|further|remaining|repeated|occasional|briefs?|notes?|quick-notes?|visits?|merlin|gateway|proxy) (?:new )?(?:`?[45]\d\d`?s(?:, |,? (?:and|or) ))*`?[45]\d\d`?s\b(?!\/| (?:to|per|elapsed|duration|budget|limit|timeout|window|cap|wait|delay|pause|gap|run|mark)\b)/gi,
      list => list.replace(/`?\b([45]\d\d)`?s\b/g, "$1 responses"))
    .replace(/\b(tap|then|one extra) \*\*← ([\w -]+)\*\*/gi, "$1 left arrow $2")
    .replace(/\b(tap|then) \*\*([\w -]+) →\*\*/gi, "$1 $2 right arrow")
    .replace(/\bin `\.`,(?= `\.\/)/g, "in the current directory,")
    .replace(/`([\w.-]+\/)`\/`([\w.-]+\/)`(?= files\b)/g, "$1 and $2");
  // Mark the build number, not the adjacent Git tip. Neither a
  // walking distance nor a duration inside a path is a CI measurement.
  text = text.replace(/\b(main) (`\d+` on `[a-f\d]{7,40}`) (?=also succeeded\b)/gi, "$1 build $2 ")
    .replace(/`(\d+(?:\.\d+)?) m`(?= PR `TestData` runs\b)/g, "$1 minutes")
    .replace(/`Standalone ↗`/g, "Standalone, opens externally");
  if (/\bjob-min\b/.test(text)) {
    text = text
      .replace(/(`\d+\.\d+) m`(?= = `\d+(?:\.\d+)?%`)/g, "$1 minutes`")
      .replace(/(`#\d+`, |scope-only (?:runs )?\(|`TestData` runs \(|`SynthScope` runs ate |targeted fetch saves |false positives = |(?:`\d+` )?main = |coverage loss \()`(~?\d+\.\d+) m`/gi, "$1$2 minutes")
      .replace(/(\bScope-only \()`(\d+)` × `~(\d+\.\d+) m`/gi, "$1$2 times about $3 minutes")
      .replace(/(\[\d+(?:st|nd|rd|th) hit\] = )`(\d+\.\d+) m`/gi, "$1$2 minutes")
      .replace(/(\bduplicates )`(\d{7,})`\/`(\d{7,})` = `(\d+\.\d+) m`/gi, "$1$2 and $3 = $4 minutes");
  }
  text = text.replace(/(`(?:[\w.-]+\/)+[a-f\d]{8}`(?:\*\*)?(?: \(?| (?:PASS|ran) (?=\d+st[;!,. )])|(?: PASS)?, (?=\d+st, `?\d+(?:\.\d+)? s\b)))(\d+)st\b/gi,
    (_, label, n) => label + n + (n === "1" ? " step" : " steps"))
    .replace(/\b(\d+(?:\.\d+)?)s\/(\d+(?:\.\d+)?)s(?=`?\)(?:\*\*)? of Route calls\b)/gi, "$1 seconds of $2 seconds");

  text = text.replace(/`(\d+\.\d+) m`(?= = `\d+(?:\.\d+)?%` of (?:all|window) spend\b)/g, "$1 minutes");

  // Keep the same build, line and score endpoints in the editor input
  // and in validation. Don't treat arbitrary release paths as ranges.
  text = text
    .replace(/`([\w.-]+\.(?:kt|swift|js|ts|rs|py|go|java)):(\d+(?:\/\d+){1,})`/g, (_, file, list) => {
      const lines = list.split("/");
      return file + " lines " + lines.slice(0, -1).join(", ") + " and " + lines.at(-1);
    })
    .replace(/`peakTurnAvgTPM=(\d+(?:\.\d+)?)K`/g, "peak turn average $1 thousand tokens per minute")
    .replace(/\bRunning total on `(\d+)\/(\d+)`(?= \(`\d+` graded \/ `\d+` attempted\))/gi,
      (span, i, n) => +i > 0 && +i <= +n ? "Running total on shard " + i + " of " + n : span)
    .replace(/(?<![\w./`-])([1-9]\d*\/[1-9]\d*-tail\d*)(?= sign-in\b)/g, "`$1`")
    .replace(/(\bshard )?`([1-9]\d*)\/([1-9]\d*)-tail(\d*)`/gi,
      (span, label, i, n, part) => +i <= +n ? (label || "shard ") + i + " of " + n + " tail" + (part ? " " + part : "") : span);
  // A memory reading is not a population of threads. A score in the
  // first suites is not a count of suites.
  text = text.replace(/\bthreads at ([\d,]+) *\/ *([\d,.]+) (MiB|GiB|MB|GB)\b/g, "$1 threads, $2 $3")
    .replace(/\b(\d+)\/(\d+) of the first (\d+) live Studio suites\b/g,
      (span, hits, total, suites) => +hits <= +total && +total > 0 ? hits + " of " + total + " across the first " + suites + " live Studio suites" : span);
  // Keep a common denominator on both gap counts. Outside a
  // labelled comparison, do not turn a range into a score.
  text = text
    .replace(/(\b(?:the )?voice input picker \()([^()\n]+) ↔ ([^()\n]+)\)/gi, "$1$2 or $3)")
    .replace(/`(\d+(?:,\d{3})+)s` of `PT(\d+)M`/g, "$1 seconds of $2 minutes")
    .replace(/\b(\d+)m pace read\b/g, "$1-minute pace read");
  // Separate source lines before the number check strips thousands commas.
  // A source location has a file extension and colon; bare 106,124 stays a count.
  return text.replace(/`((?:[\w.-]+\/)*[\w.-]+\.(?:kt|swift|js|ts|rs|py|go|java)):(\d+(?:–\d+)?(?:,\d+(?:–\d+)?)+)`/g, (_, file, lines) => {
    const parts = lines.split(",").map(part => expandReferenceSpans("lines " + part).slice(6).replace("–", " to "));
    return file + " lines " + parts.slice(0, -1).join(", ") + " and " + parts.at(-1);
  }).replace(/(?<![\w/-])(\bOID |\b(?:dataset|session|request|conversation|task|ID|UUID) )?(`?)[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\2(?![\w/-])/gi, (_, label, tick) =>
    // Thirty-six characters are useless to a listener. Keep the label.
    !label ? tick + "an ID" + tick : /^(?:OID|ID|UUID) $/i.test(label) ? label + "omitted" : label + "ID")
    // Put the run next to its number so it can't be read as the commit.
    .replace(/\brun for this commit \(`(\d{7,})`\)/g, "run $1 for this commit")
    .replace(/`-([a-z][a-z-]+)`(?![\w/])/g, "$1 flag");
}

// Controller QA reports note-on, note-off and clock counts, not a fraction.
// Keep all three values in the text checked for quantity loss.
function midiCounts(text) {
  if (!/\b(?:MIDI|stuck notes|on \/ \d+ off)\b/i.test(text)) return text;
  const count = (n, noun) => n + " " + noun + (n === "1" ? "" : "s");
  text = text.replace(/(?<![\w./])(\d+)\/(\d+)\/(\d+) stk\b(?!\/)/g,
    (_, on, off, stuck) => [count(on, "note-on event"), count(off, "note-off event"), count(stuck, "stuck note")].join(", "));
  return text.replace(/(?<![\w./])(\d+)(?: on \/ |\/)(\d+)(?: off \/ |\/)(\d+) clk\b(?: \/ (\d+) stuck\b)?(?!\/)/g,
    (_, on, off, ticks, stuck) => [count(on, "note-on event"), count(off, "note-off event"), count(ticks, "clock tick"),
      ...(stuck === undefined ? [] : [count(stuck, "stuck note")])].join(", "));
}

// In benchmark deltas the result shares a denominator with the baseline.
// Require a metric cue; arrows elsewhere can lead to a date or fraction.
function comparisonCounts(text) {
  // For coordinated click tests only the first reading carries a label.
  // Inherit it for a second reading only with a matching denominator.
  const clickTests = /\b(?:triple-click routing|modified clicks|triple clicks|physical-gesture preservation|visual targets)(?: —|,)? `?$/i;
  return text.replace(/(?<![\w./])(\d+)[ \t]*→[ \t]*(\d+)[ \t]*\/[ \t]*(\d+(?:,\d{3})*)\b(?![/.]\d|\/|,\d)/g, (span, a, b, total, at) => {
    const limit = Number(total.replaceAll(",", ""));
    if (!limit || +a > limit || +b > limit) return span;
    const before = text.slice(0, at);
    const after = text.slice(at + span.length);
    const prior = before.match(/(\d+)→(\d+)\/(\d+(?:,\d{3})*)`? & `?$/);
    // Only inherit a heading from the same table, in the same column.
    const lines = before.split("\n");
    let header = lines.length - 1;
    const column = lines.at(-1).split("|").length - 1;
    if ((column > 0 && lines[header].split("|")[column]?.trim().toLowerCase() === "transcription errors")
      || clickTests.test(before)
      || /\b(?:live correct clicks|physical keys —|malformed local bindings|AX tab-role binding —|physical key chords|visual drag grounding|click binding|partial-word search|blocks dropped(?: from)?|UI-Vision (?:Basic|Functional)|ScreenSpot-(?:Pro|v2)|OSWorld-G) (?:\*\*)?`?$/i.test(before)
      || (prior && prior[3] === total && +prior[1] <= limit && +prior[2] <= limit && clickTests.test(before.slice(0, prior.index)))
      || /\b(?:wrong-app proposals|direct options|pressables|retries|(?:window|pressable AX|AX pressable|click-modifier) binding(?: —)?) `?$/i.test(before)
      || /\b(?:hits|wrong proposals|wrong inputs|on-target|gaze-elsewhere|visible-target fallback|scoped edit|names overrid(?:e|ing) gaze|icons|(?:control|keyboard|label|field|local) binding|(?:button-kind )?label reads|(?:AX|button-kind) function (?:questions|explanations)|(?:quoted )?field separators|field-separator protection|field assignments,|field to "[^"\n]{1,80}"`?,|terminal symbol chords|exact control requests|indicated-role answers|exact label|scoped AX explanation,|AXPress|Act overview(?: edge)?) `?$/i.test(before)
      || /^`? (?:recoveries|positives|full names|role forms guarded|correct prior (?:button|acronym)|correct delivered|wrong clicks|wrong-app proposals|missing-target proposals|invalid proposals|exact|(?:visible )?hits|both Cascade|on \d+ dense buttons)\b/i.test(after)) return a + " of " + total + " to " + b + " of " + total;
    return span;
  });
}

/** The line as the model gets it, and the names in it that must come back unchanged. */
export function labelNotation(original, names = {}) {
  const text = expandReferenceSpans(comparisonCounts(midiCounts(speechLabels(original))));
  const input = text.replace(/\b\d{7,40}\b/g, (id, offset) => !Object.hasOwn(names, id) && markedCommit(text, offset) ? numericPrefix(id) : id);
  return { input, literals: literalReferences(original) };
}
