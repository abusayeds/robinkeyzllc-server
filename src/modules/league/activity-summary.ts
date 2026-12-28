/**
 * V8 item 4: the sentence a commissioner change writes to the league
 * activity log (and League News), saying what changed from what to what.
 */

const DATE = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

/** Settings keys that hold dollar figures. */
const MONEY = /cap|tax|apron|salary|exception|mle|minimum|maximum|amount/i;

/** "maxRosterSize" → "Max roster size". */
export function fieldLabel(key: string) {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatValue(key: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return 'none';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (value instanceof Date) return DATE.format(value);
  if (typeof value === 'number') {
    return MONEY.test(key) && Math.abs(value) >= 1000
      ? `$${Math.round(value).toLocaleString('en-US')}`
      : String(value);
  }
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'none';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value as string);
}

const same = (a: unknown, b: unknown) => {
  if (a instanceof Date || b instanceof Date) {
    return (
      a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    );
  }
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
};

/** "Max roster size 15 → 13; Salary cap $140,588,000 → $150,000,000". */
export function describeChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: string[],
) {
  return keys
    .filter((key) => !same(before[key], after[key]))
    .map(
      (key) =>
        `${fieldLabel(key)} ${formatValue(key, before[key])} → ${formatValue(key, after[key])}`,
    )
    .join('; ');
}

export const formatDate = (date: Date) => DATE.format(date);
