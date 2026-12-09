import { createHash, randomBytes } from 'crypto';

// Spec §1 "No rerolls": every random value is generated once, locked and
// reused. Each player profile gets one random seed when it is created; every
// draw is derived from that seed and the draw's name, so asking again always
// gives the same answer. The values are also stored on their rows, so a
// change to this file can never move a value already drawn.

export const newSeed = () => randomBytes(16).toString('hex');

/** A number in [0, 1) fixed by the seed and the name of the draw. */
export function draw(seed: string, name: string): number {
  const hash = createHash('sha256').update(`${seed}:${name}`).digest();
  // 48 bits is plenty and stays exact in a double.
  return hash.readUIntBE(0, 6) / 2 ** 48;
}

/** A number in [lo, hi). */
export const drawBetween = (
  seed: string,
  name: string,
  lo: number,
  hi: number,
) => lo + draw(seed, name) * (hi - lo);

/** A whole number in [lo, hi], both ends included. */
export const drawInt = (seed: string, name: string, lo: number, hi: number) =>
  lo + Math.floor(draw(seed, name) * (hi - lo + 1));

/** Picks one key by weight (weights need not sum to 100). */
export function drawWeighted<K extends string>(
  seed: string,
  name: string,
  weights: Record<K, number>,
): K {
  const entries = (Object.entries(weights) as [K, number][]).filter(
    ([, w]) => w > 0,
  );
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  let roll = draw(seed, name) * total;
  for (const [key, weight] of entries) {
    if (roll < weight) return key;
    roll -= weight;
  }
  return entries[entries.length - 1][0];
}
