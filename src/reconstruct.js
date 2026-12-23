import path from "node:path";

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
    if (!patch.replaceAll && cur.indexOf(old, idx + old.length) >= 0) return { ok: false, content: cur, applied };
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

function toBytes(content) {
  return typeof content === "string" ? Buffer.from(content, "utf8") : content;
}

function splitLines(buf) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      lines.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  lines.push(buf.subarray(start));
  return lines;
}

// A fragment (a partial read) is consistent when its lines form a contiguous block of
// the current content; only its last line may be a prefix (a read truncated mid-line).
export function fragmentConsistent(current, fragment) {
  if (current == null || fragment == null) return true;
  if (typeof current !== "string" && !Buffer.isBuffer(current)) return true;
  if (typeof fragment !== "string" && !Buffer.isBuffer(fragment)) return true;
  const cur = splitLines(toBytes(current));
  const frag = splitLines(toBytes(fragment));
  if (frag.length && frag[frag.length - 1].length === 0) frag.pop();
  if (!frag.length) return true;
  for (let start = 0; start < cur.length; start++) {
    let ok = true;
    for (let k = 0; k < frag.length; k++) {
      const curLine = cur[start + k];
      if (curLine === undefined) {
        ok = false;
        break;
      }
      if (k === frag.length - 1) {
        if (!curLine.subarray(0, frag[k].length).equals(frag[k])) {
          ok = false;
          break;
        }
      } else if (!curLine.equals(frag[k])) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// Turn rename events into destination content events: the destination at that moment is
// the source's reconstructed content. Directory renames map every source file by suffix.
export function expandRenames(byPath, renames) {
  const records = [];
  for (const rn of sortEvents((renames || []).filter((r) => r.path && r.fromPath))) {
    const src = path.resolve(rn.fromPath);
    const dest = path.resolve(rn.path);
    const pairs = [];
    if (byPath.has(src)) {
      pairs.push([src, dest]);
    } else {
      for (const key of [...byPath.keys()]) {
        if (key.startsWith(src + path.sep)) pairs.push([key, path.join(dest, path.relative(src, key))]);
      }
    }
    for (const [from, to] of pairs) {
      const before = (byPath.get(from) || []).filter((e) => eventBefore(e, rn));
      const res = reconstructPath(before);
      if (res.content == null) continue;
      const events = byPath.get(to) || [];
      events.push({
        ...rn,
        path: to,
        kind: res.label === "Full" ? "full" : "fragment",
        content: res.content,
        label: `rename from ${from}`,
        description: res.label === "Full" ? "rename" : "rename from partial source",
        canOverwrite: false,
        renamedFrom: from,
      });
      byPath.set(to, events);
    }
    records.push({ src, dest, timestamp: rn.timestamp ?? null, seq: rn.seq ?? 0, event: rn });
  }
  return records;
}

// A source path is not reported as lost when its last removal is a rename and the
// destination exists or is itself reported.
export function filterRenamedSources(lost, records, destExists = () => false) {
  const reported = new Set((lost || []).map((f) => f.absPath));
  return (lost || []).filter((f) => {
    if (f.lostKind !== "missing") return true;
    const rec = (records || [])
      .filter((r) => r.src === f.absPath || f.absPath.startsWith(r.src + path.sep))
      .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0) || (b.seq ?? 0) - (a.seq ?? 0))[0];
    if (!rec) return true;
    if ((f.events || []).some((e) => eventBefore(rec.event, e))) return true;
    const dest = rec.src === f.absPath ? rec.dest : path.join(rec.dest, path.relative(rec.src, f.absPath));
    return !(reported.has(dest) || destExists(dest));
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
  let changedAfterFull = false;
  let deletedAfterFull = false;
  let inconsistentFragment = false;
  const versions = [];
  const fragments = [];
  let lastEvent = null;
  let lastExistence = null;

  for (const ev of events) {
    lastEvent = ev;
    if (ev.kind === "full" && ev.content != null) {
      current = ev.content;
      fullInfo = ev;
      baseLabel = ev.label || ev.description || "full copy";
      edits = 0;
      failedPatch = false;
      changedAfterFull = false;
      deletedAfterFull = false;
      inconsistentFragment = false;
      versions.push(ev);
    } else if (ev.kind === "patch") {
      if (current === null) {
        hasPatchWithoutBase = true;
      } else if (typeof current !== "string") {
        if ((ev.patches || []).length) failedPatch = true;
      } else {
        const res = applyPatches(current, ev.patches || []);
        if (res.ok) {
          current = res.content;
          edits++;
        } else {
          failedPatch = true;
        }
      }
    } else if (ev.kind === "fragment" && ev.content != null) {
      // Compare with the content as it was when this read happened, before later patches.
      if (current !== null && !fragmentConsistent(current, ev.content)) inconsistentFragment = true;
      fragments.push(ev);
    } else if (ev.kind === "changed") {
      lastExistence = ev;
      if (current !== null && !deletedAfterFull) changedAfterFull = true;
    } else if (ev.kind === "seen" || ev.kind === "delete") {
      lastExistence = ev;
      if (ev.kind === "delete") deletedAfterFull = true;
    }
  }

  const lastTime = events.reduce((m, e) => (Number.isFinite(e.timestamp) && e.timestamp > m ? e.timestamp : m), 0) || null;
  if (current !== null) {
    let description = baseLabel;
    if (edits > 0) description += ` + ${edits} edit${edits === 1 ? "" : "s"}`;
    if (failedPatch) description += " (later patch did not match)";
    if (changedAfterFull) description += " (a later change was not captured)";
    if (inconsistentFragment) description += " (later read shows different content)";
    return {
      label: failedPatch || changedAfterFull || inconsistentFragment ? "Partial" : "Full",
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
    if (changedAfterFull) description += " (a later change was not captured)";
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
