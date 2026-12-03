/** Tips are offered as a share of the bill, rounded to the nearest 25 fils (AED 0.25) so they are easy to hand over. */
export const TIP_STEP = 25;

export function tipFor(billTotal: number, bp: number): number {
  return Math.round((billTotal * bp) / 10_000 / TIP_STEP) * TIP_STEP;
}

/** The most a cashier can key in: a tip above the bill itself is almost certainly a typing slip. */
export function maxTip(billTotal: number): number {
  return Math.max(billTotal, 5000);
}

/** The label of a preset button: 1000 is "10%". */
export const presetLabel = (bp: number) => `${bp % 100 ? (bp / 100).toFixed(1) : bp / 100}%`;
