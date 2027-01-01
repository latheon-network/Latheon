// Joining notes (src/join.js) without a chain: value is kept, limits hold, and rounds end with the fewest notes.
// Usage: node pq/sdk/test/join.mjs
import { planJoins } from '../src/join.js';
import { split } from '../src/pay.js';
let passed = 0, failed = 0;
const check = (name, ok, x = '') => { if (ok) passed++; else { failed++; console.log('FAIL ' + name, x); } };
const why = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
const NINE = [10000, 5000, 1000, 500, 100, 50, 10, 5, 1], FOUR = [100, 50, 10, 1];
let id = 0; const make = (pools) => pools.map((pool) => ({ pool, id: ++id })), sum = (ns, den) => ns.reduce((s, n) => s + den[n.pool], 0);
/** Plays all rounds and returns the numbers of rounds, payments and notes left. Throws if a rule is broken. */
function play(notes, den, opts = {}) {
  const max = opts.maxNotes ?? 16, total = sum(notes, den); let rounds = 0, payments = 0;
  for (;;) {
    const plan = planJoins(notes, den, opts); if (!plan.length) break;
    const spent = plan.flatMap((p) => p.notes);
    if (new Set(spent.map((n) => n.id)).size !== spent.length || !spent.every((n) => notes.includes(n))) throw new Error('a note twice or from nowhere');
    for (const p of plan) {
      if (p.notes.length > max || p.outputs.length >= p.notes.length) throw new Error('a payment too large or useless');
      if (p.notes.some((n, i) => i && p.notes[i - 1].pool > n.pool)) throw new Error('not sorted by pool');
      if (sum(p.notes, den) !== p.outputs.reduce((s, i) => s + den[i], 0)) throw new Error('value changed');
    }
    notes = [...notes.filter((n) => !spent.includes(n)), ...make(plan.flatMap((p) => p.outputs))]; rounds++; payments += plan.length;
    if (sum(notes, den) !== total || rounds > 60) throw new Error('value changed or no end');
  }
  return { rounds, payments, notes: notes.length, fewest: den[0] >= total ? split(total, den).length : Math.floor(total / den[0]) + (total % den[0] ? split(total % den[0], den).length : 0) };
}
check('nothing to join', planJoins([], NINE).length === 0 && planJoins(make([0, 0, 1, 2, 3, 4, 5, 6, 7, 8]), NINE).length === 0);
check('five notes of 1 become a 5', JSON.stringify(planJoins(make([8, 8, 8, 8, 8]), NINE).map((p) => p.outputs)) === '[[7]]');
check('four notes of 1 stay', planJoins(make([8, 8, 8, 8]), NINE).length === 0);
{ const p = planJoins(make([...Array(47).fill(3), 2, 2, 2, 2]), FOUR); check('10 ones and 4 tens become one 50', p[0].notes.length === 14 && p[0].outputs.join() === '1', JSON.stringify(p[0].outputs)); }
{ const r = play(make(Array(100).fill(8)), NINE); check('a hundred notes of 1 end as one 100', r.notes === 1, JSON.stringify(r)); console.log('100 x 1:', JSON.stringify(r)); }
// Random days of a shop: prices split into notes as the wallets do it.
let seed = 7; const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
let ok = true, worst = '';
for (let i = 0; i < 400 && ok; i++) {
  const den = i % 2 ? NINE : FOUR, max = [2, 5, 10, 16][rnd(4)], notes = make(Array.from({ length: 1 + rnd(12) }, () => split(1 + rnd(1200), den)).flat());
  try { const r = play(notes, den, { maxNotes: max }); const canJoin = max >= 10 || (max >= 5 && den === NINE); if (canJoin && r.notes !== r.fewest) { ok = false; worst = JSON.stringify({ r, max }); } } catch (e) { ok = false; worst = e.message; }
}
check('400 random days: value kept, limits kept, fewest notes at the end', ok, worst);
{ const day = make(Array.from({ length: 50 }, () => split(1 + rnd(300), NINE)).flat()), t = performance.now(), plan = planJoins(day, NINE), ms = performance.now() - t, r = play(day, NINE); console.log(`50 sales, ${day.length} notes: first round ${plan.length} payments planned in ${ms.toFixed(0)} ms; all ${r.rounds} rounds, ${r.payments} payments, ${r.notes} notes left`); check('a day of 50 sales', r.notes === r.fewest); }
check('limit on payments', planJoins(make(Array(100).fill(8)), NINE, { maxPayments: 2 }).length === 2);
check('refused: sizes that do not divide, a pool that is not there, one note a payment', /dividing/.test(why(() => planJoins([], [10, 4]))) && /unknown/.test(why(() => planJoins([{ pool: 9 }], NINE))) && /two notes/.test(why(() => planJoins([], NINE, { maxNotes: 1 }))));
console.log(`${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
