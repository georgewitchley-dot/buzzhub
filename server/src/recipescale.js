// Recipe scaling for catering: scale one or more dishes to a number of portions or guests, using the recipe card yield
// (item_recipes for the ingredients, recipe_cards for yield, prep time and steps). Gives each dish's scaled ingredients,
// one combined shopping list, friendly units, ingredient cost, total cost and cost per portion. No tables of its own.
import { z } from 'zod';
import { db } from './db.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r2 = (x) => Math.round(x * 100) / 100;

/** Sensible rounding: whole numbers from 100, one decimal from 10, two from 0.1, three below that. */
export const nice = (x) => {
  const a = Math.abs(x);
  if (a >= 100) return Math.round(x);
  if (a >= 10) return Math.round(x * 10) / 10;
  if (a >= 0.1) return Math.round(x * 100) / 100;
  return Math.round(x * 1000) / 1000;
};
const UNITS = {
  g: ['g', 'gr', 'gram', 'grams'], ml: ['ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres'], oz: ['oz', 'ounce', 'ounces'],
  tsp: ['tsp', 'teaspoon', 'teaspoons'], tbsp: ['tbsp', 'tbs', 'tablespoon', 'tablespoons'],
};
const kindOf = (unit) => { const u = String(unit || '').trim().toLowerCase(); for (const [k, l] of Object.entries(UNITS)) if (l.includes(u)) return k; return null; };
/** A quantity in the ingredient's unit, moved to a bigger unit when it reads better (g→kg, ml→l, oz→lb, tsp→tbsp→cup). */
export function friendly(qty, unit) {
  let k = kindOf(unit); let q = qty; let u = unit;
  if (k === 'g' && q >= 1000) { q /= 1000; u = 'kg'; }
  else if (k === 'ml' && q >= 1000) { q /= 1000; u = 'l'; }
  else if (k === 'oz' && q >= 16) { q /= 16; u = 'lb'; }
  else {
    if (k === 'tsp' && q >= 3) { q /= 3; u = 'tbsp'; k = 'tbsp'; }
    if (k === 'tbsp' && q >= 4) { q /= 16; u = 'cup'; }
  }
  return { amount: nice(q), amountUnit: u };
}

export function registerRecipeScale({ staff, h }) {
  const { parse, requireAuth } = h;
  const mgr = requireAuth('manager');

  staff.post('/recipes/scale', mgr, (req, res) => {
    const b = parse(z.object({
      lines: z.array(z.object({ itemId: z.number().int(), portions: z.number().positive().max(100000) })).min(1).max(40),
      name: z.string().trim().max(80).optional(),
    }), req.body);
    const items = []; const shop = new Map();
    for (const l of b.lines) {
      const m = db.prepare('SELECT id, name, category, price_cents FROM menu_items WHERE id = ?').get(l.itemId);
      if (!m) throw err('That dish was not found', 404);
      const c = db.prepare('SELECT * FROM recipe_cards WHERE item_id = ?').get(m.id);
      const yieldQty = c && c.yield_qty > 0 ? c.yield_qty : 1;
      const factor = l.portions / yieldQty;
      const ings = db.prepare('SELECT g.id, g.name, g.unit, g.cost_cents, r.qty FROM item_recipes r JOIN ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ?').all(m.id)
        .sort((x, y) => cmp(x.name, y.name) || x.id - y.id);
      let cost = 0;
      const lines = ings.map((g) => {
        const q = g.qty * factor; cost += q * g.cost_cents;
        const s = shop.get(g.id) || { ingredientId: g.id, name: g.name, unit: g.unit, cents: g.cost_cents, qty: 0, usedIn: [] };
        s.qty += q; if (!s.usedIn.includes(m.name)) s.usedIn.push(m.name); shop.set(g.id, s);
        return { ingredientId: g.id, name: g.name, unit: g.unit, perBatch: g.qty, qty: nice(q), ...friendly(q, g.unit), costCents: r2(q * g.cost_cents) };
      });
      const has = lines.length > 0; const costCents = Math.round(cost);
      const steps = c ? JSON.parse(c.steps) : [];
      items.push({ itemId: m.id, name: m.name, category: m.category, priceCents: m.price_cents, portions: l.portions, hasRecipe: has, flag: has ? null : 'No recipe yet',
        hasCard: Boolean(c), yieldQty, yieldUnit: c ? c.yield_unit : 'portion', batches: r2(factor),
        prepMinutes: c ? c.prep_minutes : null, totalPrepMinutes: c && c.prep_minutes !== null ? Math.round(c.prep_minutes * factor) : null,
        steps: steps.map((s) => s.text), notes: c?.notes || '', ingredients: lines,
        costCents: has ? costCents : null, costPerPortionCents: has ? Math.round(costCents / l.portions) : null });
    }
    const shopping = [...shop.values()].sort((x, y) => cmp(x.name, y.name) || x.ingredientId - y.ingredientId)
      .map((s) => ({ ingredientId: s.ingredientId, name: s.name, unit: s.unit, qty: nice(s.qty), ...friendly(s.qty, s.unit), costCents: r2(s.qty * s.cents), usedIn: s.usedIn }));
    const priced = items.filter((i) => i.hasRecipe);
    const costCents = priced.reduce((a, i) => a + i.costCents, 0); const pricedPortions = priced.reduce((a, i) => a + i.portions, 0);
    res.json({ name: b.name || null, portions: items.reduce((a, i) => a + i.portions, 0), items, shopping, costCents,
      costPerPortionCents: pricedPortions ? Math.round(costCents / pricedPortions) : null, missing: items.filter((i) => !i.hasRecipe).map((i) => i.name) });
  });
}
