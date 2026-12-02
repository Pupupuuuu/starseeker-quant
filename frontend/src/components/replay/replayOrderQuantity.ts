export function stepReplayOrderQuantity(
  shares: number, direction: -1 | 1, minimum: number, increment: number, maximum: number,
): number {
  if (direction === 1) {
    if (shares >= maximum) return shares;
    const next = shares < minimum ? minimum : minimum + (Math.floor((shares - minimum) / increment) + 1) * increment;
    return Math.min(maximum, next);
  }
  if (shares > maximum) return maximum;
  if (shares <= minimum) return 0;
  return minimum + (Math.ceil((shares - minimum) / increment) - 1) * increment;
}
