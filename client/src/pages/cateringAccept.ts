// The line owners see once a catering client accepted the quote online (Scale for catering page and the quote).
import { money } from '../lib';

/** "Accepted by Ann Sample on Mar 3 for $1,180.00" */
export function acceptedText(a: { name: string; at: string; totalCents: number | null }, cur: string) {
  const day = new Date(`${String(a.at).replace(' ', 'T')}Z`).toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `Accepted by ${a.name} on ${day} for ${money(a.totalCents, cur)}`;
}
