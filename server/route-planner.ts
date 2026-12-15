/**
 * Delivery route planning.
 *
 * 1. Ask OSRM for real road driving times between every pair of points
 *    (depot + stops) in one "table" request.
 * 2. Work out the stop order here: the van starts at the depot and may finish
 *    at whichever stop gives the shortest total drive. Several starting
 *    orders are each improved with 2-opt and Or-opt moves on the real
 *    driving times, and the best is kept.
 * 3. Ask OSRM for the road geometry of that order, for the map.
 *
 * OSRM_URL can point at a self-hosted OSRM; the default is the public demo
 * server, which has no live traffic and limits heavy use, so results are
 * cached briefly.
 */

export type Stop = { id: number; lat: number; lng: number };
export type RoutePlan = {
  source: "osrm";
  orderedStopIds: number[];
  geometry: [number, number][];
  distanceMeters: number;
  durationSeconds: number;
  legs: { distanceMeters: number; durationSeconds: number }[];
};

const OSRM = (process.env.OSRM_URL || "https://router.project-osrm.org").replace(/\/+$/, "");
const MAX_TABLE_POINTS = 100; // public demo server limit
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; plan: RoutePlan }>();

async function osrm(path: string): Promise<any> {
  const res = await fetch(`${OSRM}${path}`, {
    headers: { "User-Agent": "SimpleKitchenPrepDeliveryRoutes/1.0" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`OSRM routing error (${res.status})`);
  const body = await res.json() as any;
  if (body?.code && body.code !== "Ok") throw new Error(`OSRM: ${body.message || body.code}`);
  return body;
}

/** Cost of visiting `order` (indexes into the matrix) starting from point 0. */
function pathCost(m: number[][], order: number[]): number {
  let cost = 0;
  let prev = 0;
  for (const i of order) { cost += m[prev][i]; prev = i; }
  return cost;
}

function nearestNeighbour(m: number[][], n: number, first?: number): number[] {
  const left = new Set(Array.from({ length: n }, (_, i) => i + 1));
  const order: number[] = [];
  let at = 0;
  if (first !== undefined) { order.push(first); left.delete(first); at = first; }
  while (left.size) {
    let best = -1, bestCost = Infinity;
    for (const j of Array.from(left)) if (m[at][j] < bestCost) { bestCost = m[at][j]; best = j; }
    order.push(best); left.delete(best); at = best;
  }
  return order;
}

/** Cheapest insertion: grow the path by placing each stop where it adds least. */
function cheapestInsertion(m: number[][], n: number): number[] {
  const left = new Set(Array.from({ length: n }, (_, i) => i + 1));
  const order: number[] = [];
  while (left.size) {
    let best = { cost: Infinity, stop: -1, pos: 0 };
    for (const s of Array.from(left)) {
      for (let pos = 0; pos <= order.length; pos++) {
        const prev = pos === 0 ? 0 : order[pos - 1];
        const next = pos < order.length ? order[pos] : -1;
        const added = m[prev][s] + (next >= 0 ? m[s][next] - m[prev][next] : 0);
        if (added < best.cost) best = { cost: added, stop: s, pos };
      }
    }
    order.splice(best.pos, 0, best.stop);
    left.delete(best.stop);
  }
  return order;
}

/** Improve an order with segment reversals (2-opt) and segment moves (Or-opt) until nothing helps. */
function improve(m: number[][], start: number[], deadline: number): number[] {
  let order = start.slice();
  let cost = pathCost(m, order);
  const n = order.length;
  let improved = true;
  while (improved && Date.now() < deadline) {
    improved = false;
    // 2-opt: reverse order[i..j]. Driving times are not symmetric, so cost the whole path.
    for (let i = 0; i < n - 1 && Date.now() < deadline; i++) {
      for (let j = i + 1; j < n; j++) {
        const cand = order.slice(0, i).concat(order.slice(i, j + 1).reverse(), order.slice(j + 1));
        const c = pathCost(m, cand);
        if (c < cost - 1e-6) { order = cand; cost = c; improved = true; }
      }
    }
    // Or-opt: move a run of 1-3 stops elsewhere (either direction).
    for (let len = 1; len <= 3; len++) {
      for (let i = 0; i + len <= n && Date.now() < deadline; i++) {
        const seg = order.slice(i, i + len);
        const rest = order.slice(0, i).concat(order.slice(i + len));
        let moved = false;
        for (let pos = 0; pos <= rest.length && !moved; pos++) {
          for (const s of len > 1 ? [seg, seg.slice().reverse()] : [seg]) {
            if (pos === i && s === seg) continue; // that's where it already is
            const cand = rest.slice(0, pos).concat(s, rest.slice(pos));
            const c = pathCost(m, cand);
            if (c < cost - 1e-6) { order = cand; cost = c; improved = true; moved = true; break; }
          }
        }
      }
    }
  }
  return order;
}

/**
 * Best open path from point 0 through points 1..n of the matrix, ending
 * anywhere. Returns matrix indexes (1..n) in visiting order.
 */
export function solveOpenPath(m: number[][], timeBudgetMs = 1500): number[] {
  const n = m.length - 1;
  if (n <= 0) return [];
  if (n <= 9) return bruteForce(m, n);
  const deadline = Date.now() + timeBudgetMs;
  const starts = [cheapestInsertion(m, n), nearestNeighbour(m, n)];
  // Nearest-neighbour runs that begin at different early stops.
  const firstStops = Array.from({ length: n }, (_, i) => i + 1).sort((a, b) => m[0][a] - m[0][b]).slice(0, 6);
  for (const f of firstStops) starts.push(nearestNeighbour(m, n, f));
  let best: number[] = starts[0];
  let bestCost = Infinity;
  for (const s of starts) {
    if (Date.now() >= deadline && bestCost < Infinity) break;
    const o = improve(m, s, deadline);
    const c = pathCost(m, o);
    if (c < bestCost) { best = o; bestCost = c; }
  }
  // Shake the best route (swap two chunks around) and re-improve, keeping
  // any better result, until time runs out or it stops finding gains.
  let seed = 12345;
  const rnd = (k: number) => { seed = (seed * 16807) % 2147483647; return seed % k; };
  for (let tries = 0, stale = 0; n >= 8 && stale < 150 && Date.now() < deadline; tries++) {
    const cuts = [rnd(n - 2) + 1, rnd(n - 2) + 1, rnd(n - 2) + 1].sort((a, b) => a - b);
    if (cuts[0] === cuts[1] || cuts[1] === cuts[2]) continue;
    const shaken = best.slice(0, cuts[0]).concat(best.slice(cuts[1], cuts[2]), best.slice(cuts[0], cuts[1]), best.slice(cuts[2]));
    const o = improve(m, shaken, deadline);
    const c = pathCost(m, o);
    if (c < bestCost - 1e-6) { best = o; bestCost = c; stale = 0; } else stale++;
  }
  return best;
}

function bruteForce(m: number[][], n: number): number[] {
  let best: number[] = [], bestCost = Infinity;
  const used = new Array(n + 1).fill(false);
  const cur: number[] = [];
  const go = (at: number, cost: number) => {
    if (cost >= bestCost) return;
    if (cur.length === n) { best = cur.slice(); bestCost = cost; return; }
    for (let j = 1; j <= n; j++) if (!used[j]) {
      used[j] = true; cur.push(j);
      go(j, cost + m[at][j]);
      cur.pop(); used[j] = false;
    }
  };
  go(0, 0);
  return best;
}

export async function planRoute(depot: { lat: number; lng: number }, stops: Stop[]): Promise<RoutePlan> {
  // The same stop at the same place twice is one drop for routing purposes.
  const key = [depot, ...stops].map(p => `${(p as Stop).id ?? "d"}:${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(";");
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.plan;

  const points = [depot, ...stops];
  if (points.length > MAX_TABLE_POINTS) throw new Error(`Too many stops to plan in one route (${stops.length}); split the run`);
  const coords = points.map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");

  const table = await osrm(`/table/v1/driving/${coords}?annotations=duration`);
  const durations: number[][] = table.durations;
  if (!Array.isArray(durations) || durations.length !== points.length) throw new Error("Road router returned no driving times");
  // Unreachable pairs come back null: treat them as very slow rather than failing.
  const m = durations.map(row => row.map(v => (typeof v === "number" && Number.isFinite(v) ? v : 1e6)));

  const order = solveOpenPath(m).map(i => stops[i - 1]);
  const routeCoords = [depot, ...order].map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
  const route = await osrm(`/route/v1/driving/${routeCoords}?overview=full&geometries=geojson&steps=false`);
  const r = route?.routes?.[0];
  if (!r) throw new Error("Road router returned no route");

  const plan: RoutePlan = {
    source: "osrm",
    orderedStopIds: order.map(s => s.id),
    geometry: (r.geometry?.coordinates || []).map((pair: number[]) => [pair[1], pair[0]] as [number, number]),
    distanceMeters: Number(r.distance || 0),
    durationSeconds: Number(r.duration || 0),
    legs: (r.legs || []).map((leg: any) => ({ distanceMeters: Number(leg.distance || 0), durationSeconds: Number(leg.duration || 0) })),
  };
  cache.set(key, { at: Date.now(), plan });
  if (cache.size > 50) cache.delete(cache.keys().next().value!);
  return plan;
}
