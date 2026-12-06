export function meetsHighlightThreshold(ratio, percent) {
  // Allow for rounding when a pair of prices lands exactly on the threshold.
  return ratio != null && ratio + ratio * Number.EPSILON >= percent / 100;
}

export function createHighlightWatch(qualifies = Boolean) {
  let previous = null;
  return {
    reset() {
      previous = null;
    },
    observe(startedAt, matches, names) {
      if (previous?.startedAt === startedAt) return [];
      if (!previous && names.length && !matches.length) return [];
      const tracked = new Set(names);
      const known = new Map(Array.from(previous?.known ?? []).filter(([name]) => tracked.has(name)));
      const added = [];
      for (const [name, value] of matches) {
        // Apply today's rule to both observations so a settings change alone stays quiet.
        if (previous && qualifies(value) && !qualifies(known.get(name))) added.push(name);
        known.set(name, value);
      }
      previous = { startedAt, known };
      return added;
    },
  };
}
