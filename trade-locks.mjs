export function activeTradeLocks(locks = [], now = Date.now()) {
  return locks.filter(lock => lock.unlockAt === null || lock.unlockAt > now);
}

export function lockedUnits(locks) {
  return locks.reduce((total, lock) => total + lock.quantity, 0);
}
