export const AUTO_REFRESH_MS = 10 * 60_000;

export function createHighlightWatch() {
  const snapshots = new Map();
  return {
    reset() {
      snapshots.clear();
    },
    observe(scope, startedAt, matches, names) {
      const previous = snapshots.get(scope);
      if (previous?.startedAt === startedAt) return [];
      if (!previous && names.length && !matches.length) return [];
      const tracked = new Set(names);
      const known = new Map(Array.from(previous?.known ?? []).filter(([name]) => tracked.has(name)));
      const added = [];
      for (const [name, highlighted] of matches) {
        if (previous && highlighted && known.get(name) !== true) added.push(name);
        known.set(name, highlighted);
      }
      snapshots.set(scope, { startedAt, known });
      return added;
    },
  };
}
