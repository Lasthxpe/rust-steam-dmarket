export function planTargetSale(levels, units) {
  let unfilled = units;
  let grossCents = 0;
  const fills = [];
  for (const { priceCents, quantity } of levels) {
    if (unfilled === 0) break;
    const filled = Math.min(unfilled, quantity);
    unfilled -= filled;
    grossCents += filled * priceCents;
    fills.push({ priceCents, quantity: filled });
  }
  return { filled: units - unfilled, unfilled, grossCents, fills };
}
