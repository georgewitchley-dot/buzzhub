// Dietary needs on a catering event (round 61): the form fields (Set aside, Client details, Book again) and the short
// line shown on the event, the quote, the invoice and the kitchen prep sheet. An allergy (nut allergy, or "allergy" in
// the other text) shows in red on the prep sheet.
import type { CSSProperties } from 'react';

export const DIET_KEYS: [string, string][] = [['vegetarian', 'Vegetarian'], ['vegan', 'Vegan'], ['glutenFree', 'Gluten-free'], ['dairyFree', 'Dairy-free'], ['nutAllergy', 'Nut allergy']];

export type DietForm = Record<string, string>;

/** The form's starting values from an event's dietary (or empty). */
export function dietForm(d: any): DietForm {
  const f: DietForm = { other: d?.other || '' };
  for (const [k] of DIET_KEYS) f[k] = d && d[k] > 0 ? String(d[k]) : '';
  return f;
}

/** What to send: null when nothing is filled in, or an error to show. */
export function dietBody(f: DietForm): { value: any; error?: string } {
  const out: any = { other: (f.other || '').trim() };
  let any = !!out.other;
  for (const [k, label] of DIET_KEYS) {
    const s = (f[k] || '').trim();
    if (!s) { out[k] = 0; continue; }
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 10000) return { value: null, error: `Enter ${label.toLowerCase()} as a whole number, like 4.` };
    out[k] = n; if (n > 0) any = true;
  }
  if (out.other.length > 300) return { value: null, error: 'Keep the other dietary needs to 300 characters or fewer.' };
  return { value: any ? out : null };
}

/** Whether the form differs from what the event has. */
export function dietChanged(f: DietForm, d: any): boolean {
  const a = dietBody(f).value; const b = dietBody(dietForm(d)).value;
  return JSON.stringify(a) !== JSON.stringify(b);
}

/** The count boxes and the other text. */
export function DietFields({ f, onChange, total }: { f: DietForm; onChange: (f: DietForm) => void; total?: number | null }) {
  const sum = DIET_KEYS.reduce((a, [k]) => a + (Number(f[k]) > 0 ? Number(f[k]) : 0), 0);
  return (
    <fieldset className="card" style={{ border: '1px solid var(--line, #ddd)', padding: 10, margin: 0, display: 'grid', gap: 8 }}>
      <legend style={{ fontSize: 13, fontWeight: 600, padding: '0 4px' }}>Dietary needs (optional, how many guests)</legend>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {DIET_KEYS.map(([k, label]) => (
          <label key={k} className="field" style={{ width: 96 }}><span>{label}</span>
            <input className="input" type="number" min={0} max={10000} step={1} value={f[k] || ''} placeholder="0" onChange={(e) => onChange({ ...f, [k]: e.target.value })} /></label>
        ))}
      </div>
      <label className="field"><span>Other (allergies, no pork...)</span><input className="input" maxLength={300} value={f.other || ''} placeholder="One guest has a shellfish allergy" onChange={(e) => onChange({ ...f, other: e.target.value })} /></label>
      {total !== null && total !== undefined && total > 0 && sum > total && <span className="chip rose" style={{ justifySelf: 'start' }}>That is {sum} people, more than the {total} guests</span>}
    </fieldset>
  );
}

/** "Dietary: 4 vegetarian, 1 nut allergy. Other: ..." (nothing when none). red: show an allergy in red (prep sheet). */
export function DietLine({ x, red = false, style }: { x: any; red?: boolean; style?: CSSProperties }) {
  if (!x?.dietaryText) return null;
  const alert = red && x.dietaryAllergy;
  return (
    <div className={alert ? 'diet-allergy' : undefined} style={{ ...(alert ? { color: '#b91c1c', fontWeight: 700, border: '2px solid #b91c1c', borderRadius: 6, padding: '4px 8px' } : {}), ...style }}>
      {alert ? 'ALLERGY · ' : ''}Dietary: {x.dietaryText}
    </div>
  );
}

/** What the form would show (same text as the server's dietaryText), for the printed prep sheet before the event is saved. */
export function dietPreview(f: DietForm): { dietaryText: string | null; dietaryAllergy: boolean } {
  const d = dietBody(f).value;
  if (!d) return { dietaryText: null, dietaryAllergy: false };
  const counts = DIET_KEYS.filter(([k]) => d[k] > 0).map(([k, label]) => `${d[k]} ${label.toLowerCase()}`).join(', ');
  return { dietaryText: [counts, d.other ? `Other: ${d.other}` : ''].filter(Boolean).join('. '), dietaryAllergy: d.nutAllergy > 0 || /allerg/i.test(d.other) };
}
