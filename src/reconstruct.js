export function applyPatches(content, patches) {
  let cur = content;
  let applied = 0;
  for (const patch of patches || []) {
    if (!patch || typeof patch.old !== "string" || typeof patch.new !== "string") continue;
    const old = patch.old;
    const nw = patch.new;
    if (old === "") continue;
    const idx = cur.indexOf(old);
    if (idx < 0) return { ok: false, content: cur, applied };
    if (patch.replaceAll) cur = cur.split(old).join(nw);
    else cur = cur.slice(0, idx) + nw + cur.slice(idx + old.length);
    applied++;
  }
  return { ok: true, content: cur, applied };
}

export function eventTime(e) {
  return Number.isFinite(e?.timestamp) ? e.timestamp : 0;
}

export function eventBefore(a, b) {
  const ta = eventTime(a);
  const tb = eventTime(b);
  if (ta !== tb) return ta < tb;
  return (a.seq ?? 0) < (b.seq ?? 0);
}

export function sortEvents(events) {
  return events.slice().sort((a, b) => {
    const ta = eventTime(a);
    const tb = eventTime(b);
    if (ta !== tb) return ta - tb;
    return (a.seq ?? 0) - (b.seq ?? 0);
  });
}

export function reconstructPath(inputEvents) {
  const events = sortEvents(inputEvents);
  let current = null;
  let fullInfo = null;
  let baseLabel = null;
  let edits = 0;
  let failedPatch = false;
  let hasPatchWithoutBase = false;
  const versions = [];
  const fragments = [];
  let lastEvent = null;
  let lastExistence = null;

  for (const ev of events) {
    lastEvent = ev;
    if (ev.kind === "full" && typeof ev.content === "string") {
      current = ev.content;
      fullInfo = ev;
      baseLabel = ev.label || ev.description || "full copy";
      edits = 0;
      failedPatch = false;
      versions.push(ev);
    } else if (ev.kind === "patch") {
      if (current === null) {
        hasPatchWithoutBase = true;
      } else {
        const res = applyPatches(current, ev.patches || []);
        if (res.ok) {
          current = res.content;
          edits++;
        } else {
          failedPatch = true;
        }
      }
    } else if (ev.kind === "fragment" && typeof ev.content === "string") {
      fragments.push(ev);
    } else if (ev.kind === "seen" || ev.kind === "delete") {
      lastExistence = ev;
    }
  }

  const lastTime = events.reduce((m, e) => (Number.isFinite(e.timestamp) && e.timestamp > m ? e.timestamp : m), 0) || null;
  if (current !== null) {
    let description = baseLabel;
    if (edits > 0) description += ` + ${edits} edit${edits === 1 ? "" : "s"}`;
    if (failedPatch) description += " (later patch did not match)";
    return {
      label: failedPatch ? "Partial" : "Full",
      content: current,
      description,
      fullInfo,
      fragments,
      versions,
      lastEvent,
      lastTime,
      hasPatchWithoutBase,
    };
  }
  if (fragments.length) {
    let chosen = fragments[fragments.length - 1];
    for (const f of fragments) {
      if ((f.content?.length || 0) > (chosen.content?.length || 0)) chosen = f;
    }
    let description = chosen.description || "Read fragment only";
    if (hasPatchWithoutBase) description += " (edit without full base)";
    return {
      label: "Partial",
      content: chosen.content,
      description,
      fullInfo: null,
      fragments,
      versions,
      lastEvent,
      lastTime,
      fragmentInfo: chosen,
      hasPatchWithoutBase,
    };
  }
  const desc = lastExistence?.description || (lastEvent ? `${lastEvent.description || lastEvent.kind}` : "no content survives");
  return {
    label: "Gone",
    content: null,
    description: desc,
    fullInfo: null,
    fragments,
    versions,
    lastEvent,
    lastTime,
    hasPatchWithoutBase,
  };
}
