// "The River": every tracked individual of a species, not just the one we feature.
//
// The site shows 320 animals. The corpus holds 18,424. Each journey page tells a
// solitary story, but the data is about multitudes: 848 white storks, 611 elephant
// seals. Drawn together the individual lines stop being lines and become a
// pattern, and the pattern is the actual biology (the stork's two flyways, west
// over Gibraltar and east over the Bosphorus, fall straight out of the picture).
//
// Output, loaded only when the reader asks for it:
//   public/data/river/<slug>.json   — every individual of that species, simplified
//   public/data/river/index.json    — slug -> individual count, so the page knows
//                                     whether a river exists without fetching one
//
// Two rules keep the drawing honest:
//
//   1. A line is only drawn where the tag was actually reporting. 95% of this
//      corpus sits within two days of the previous fix, so a silence of weeks is
//      rare and conspicuous, and the straight line a renderer would draw across it
//      is an invention. Those are cut, and the individual becomes several segments.
//
//   2. Points are dropped by shape, not by counting. A stork standing in a German
//      field for four months costs two points; the three weeks it spends crossing
//      the Sahara keep all of their turns. A fixed stride spends the whole budget
//      on animals that are not going anywhere.
//
// It stays cheap because it is a faint backdrop: no dates, no temperatures, and
// positions quantised to 0.1 degrees (about 11 km, well under one screen pixel at
// the zoom a whole species is framed at).
import { createReadStream, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { BAD_SPECIES, BAD_INDIVIDUALS, NON_SPECIES, SYNONYM_DUPLICATES } from "../lib/bad-species";
import { slugify } from "../lib/earth-math";
import { maskPoint } from "../lib/sensitive-species";

const R = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));

const GAP_DAYS = 14;        // longer silence than this and we stop drawing: 0.3% of fixes
const TOL = 1;              // simplification tolerance, in tenths of a degree
const MAX_POINTS = 400;     // per individual; tolerance loosens until a track fits
const MIN_INDIVIDUALS = 3;  // below this there is no river, just the animal again

function splitCsv(l: string): string[] {
  const o: string[] = []; let f = "", q = false;
  for (let i = 0; i < l.length; i++) { const c = l[i];
    if (q) { if (c === '"') { if (l[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ",") { o.push(f); f = ""; } else f += c; }
  o.push(f); return o;
}

/**
 * Ramer-Douglas-Peucker, iterative so a long track cannot overflow the stack.
 * Distances are measured in lon/lat space, which is the right space here because
 * the map is equirectangular: a point that is negligible on screen is negligible
 * in the metric too.
 */
function simplify(seg: number[], tol: number): number[] {
  const n = seg.length / 2;
  if (n < 3) return seg;
  const keep = new Uint8Array(n); keep[0] = 1; keep[n - 1] = 1;
  const t2 = tol * tol;
  const stack: number[] = [0, n - 1];
  while (stack.length) {
    const b = stack.pop()!, a = stack.pop()!;
    if (b - a < 2) continue;
    const ax = seg[a * 2], ay = seg[a * 2 + 1];
    const dx = seg[b * 2] - ax, dy = seg[b * 2 + 1] - ay;
    const len2 = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const px = seg[i * 2], py = seg[i * 2 + 1];
      let ex: number, ey: number;
      if (len2 === 0) { ex = px - ax; ey = py - ay; }
      else {
        let t = ((px - ax) * dx + (py - ay) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        ex = px - (ax + t * dx); ey = py - (ay + t * dy);
      }
      const d2 = ex * ex + ey * ey;
      if (d2 > best) { best = d2; bi = i; }
    }
    if (best > t2) { keep[bi] = 1; stack.push(a, bi, bi, b); }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(seg[i * 2], seg[i * 2 + 1]);
  return out;
}

async function main() {
  // ---- which individuals belong to which species ----
  const target = new Map<string, string>();        // individual id -> scientific name
  const perSpecies = new Map<string, number>();

  const clean = readFileSync(R("rescue/individuals_clean.csv"), "utf8").split("\n").filter(Boolean);
  const H = clean[0].split(",");
  const iId = 0, iSci = H.indexOf("scientific_name"), iElig = H.indexOf("eligible");

  for (let i = 1; i < clean.length; i++) {
    const c = splitCsv(clean[i]);
    if (c[iElig] !== "t") continue;
    const sci = c[iSci];
    if (BAD_SPECIES.has(sci) || BAD_INDIVIDUALS.has(c[iId]) || NON_SPECIES.has(sci) || SYNONYM_DUPLICATES.has(sci)) continue;
    target.set(c[iId], sci);
    perSpecies.set(sci, (perSpecies.get(sci) || 0) + 1);
  }

  // only species with enough individuals to show a population
  const wanted = new Set([...perSpecies].filter(([, n]) => n >= MIN_INDIVIDUALS).map(([s]) => s));
  for (const [id, sci] of target) if (!wanted.has(sci)) target.delete(id);

  const outliers = new Set<number>(JSON.parse(readFileSync(R("rescue/outliers.json"), "utf8")));
  console.log(`  ${wanted.size} species qualify (>= ${MIN_INDIVIDUALS} individuals), ${target.size} individuals to read`);

  // ---- one streaming pass; every clean fix, split into segments at long silences ----
  const segsOf = new Map<string, number[][]>();   // id -> list of [lon,lat,...] in tenths
  const lastTs = new Map<string, number>();
  let read = 0, cuts = 0;

  const rl = createInterface({ input: createReadStream(R("rescue/track_points.csv")), crlfDelay: Infinity });
  let first = true;
  for await (const line of rl) {
    if (first) { first = false; continue; }
    if (!line) continue;
    const c = line.split(",");
    if (c[5] !== "t") continue;
    const sci = target.get(c[1]);
    if (!sci) continue;
    if (outliers.has(+c[0])) continue;

    const la = +c[4], lo = +c[3];
    if (!Number.isFinite(la) || !Number.isFinite(lo)) continue;

    const ts = Date.parse(c[2]);
    const prev = lastTs.get(c[1]);
    const broke = prev !== undefined && Number.isFinite(ts) && (ts - prev) / 86400000 > GAP_DAYS;
    if (Number.isFinite(ts)) lastTs.set(c[1], ts);

    let segs = segsOf.get(c[1]);
    if (!segs) { segs = [[]]; segsOf.set(c[1], segs); }
    if (broke) { segs.push([]); cuts++; }

    const [mlo, mla] = maskPoint(lo, la, sci);                    // sensitive taxa stay masked
    const qlo = Math.round(mlo * 10), qla = Math.round(mla * 10); // 0.1 degree is plenty for a backdrop
    const s = segs[segs.length - 1];
    if (s.length && s[s.length - 2] === qlo && s[s.length - 1] === qla) continue; // stood still
    s.push(qlo, qla);
    read++;
  }
  console.log(`  ${read.toLocaleString()} fixes read, ${cuts.toLocaleString()} silences of over ${GAP_DAYS} days cut`);

  // ---- simplify each individual by shape, group by species, write ----
  mkdirSync(R("public/data/river"), { recursive: true });
  const bySpecies = new Map<string, { tracks: number[][]; n: number }>();
  let ptsIn = 0, ptsOut = 0;

  for (const [id, segs] of segsOf) {
    const sci = target.get(id)!;
    let tol = TOL, out: number[][] = [];
    for (;;) {
      out = segs.map((s) => simplify(s, tol)).filter((s) => s.length >= 4);
      if (out.reduce((a, s) => a + s.length, 0) / 2 <= MAX_POINTS) break;
      tol *= 2;                                                   // a very busy tracker: loosen and retry
    }
    if (!out.length) continue;                                    // nothing drawable
    ptsIn += segs.reduce((a, s) => a + s.length, 0) / 2;
    ptsOut += out.reduce((a, s) => a + s.length, 0) / 2;
    let e = bySpecies.get(sci);
    if (!e) { e = { tracks: [], n: 0 }; bySpecies.set(sci, e); }
    e.tracks.push(...out);
    e.n++;
  }
  console.log(`  ${ptsIn.toLocaleString()} points simplified to ${ptsOut.toLocaleString()} (${(100 * ptsOut / ptsIn).toFixed(1)}% kept)`);

  const index: Record<string, number> = {};
  let written = 0, bytes = 0, worst = 0, worstSlug = "";

  for (const [sci, { tracks, n }] of bySpecies) {
    if (n < MIN_INDIVIDUALS) continue;
    const slug = slugify(sci);

    // dateline-aware framing over the whole population (same approach as a journey).
    // Accumulated in a loop rather than with Math.min(...arr): a big species runs to
    // hundreds of thousands of values and the spread overflows the call stack.
    let laMin = Infinity, laMax = -Infinity;
    const lonSet = new Set<number>();
    for (const tr of tracks) {
      for (let i = 0; i < tr.length; i += 2) {
        const la = tr[i + 1] / 10;
        if (la < laMin) laMin = la;
        if (la > laMax) laMax = la;
        lonSet.add(Math.round(tr[i] / 10));
      }
    }
    const latC = (laMin + laMax) / 2;
    const latSpan = laMax - laMin;
    const ls = [...lonSet].sort((a, b) => a - b);
    let maxGap = ls[0] + 360 - ls[ls.length - 1], gapAt = ls[ls.length - 1];
    for (let k = 1; k < ls.length; k++) { const g = ls[k] - ls[k - 1]; if (g > maxGap) { maxGap = g; gapAt = ls[k - 1]; } }
    const lonSpan = Math.max(0, 360 - maxGap);
    const lonC = (((gapAt + maxGap + lonSpan / 2) + 540) % 360) - 180;

    const payload = JSON.stringify({
      slug, sci, n,
      cam: { lon: +lonC.toFixed(1), lat: +latC.toFixed(1), lonSpan: Math.round(lonSpan), latSpan: Math.round(latSpan) },
      tracks,
    });
    writeFileSync(R(`public/data/river/${slug}.json`), payload);
    index[slug] = n;
    written++; bytes += payload.length;
    if (payload.length > worst) { worst = payload.length; worstSlug = slug; }
  }

  writeFileSync(R("public/data/river/index.json"), JSON.stringify(index));
  const top = Object.entries(index).sort((a, b) => b[1] - a[1]).slice(0, 5);
  console.log(`✓ ${written} rivers written, ${(bytes / 1048576).toFixed(1)} MB total (loaded on demand, one species at a time)`);
  console.log(`  heaviest file: ${worstSlug} ${(worst / 1024).toFixed(0)} KB raw`);
  console.log(`  most individuals: ${top.map(([s, n]) => `${s} ${n}`).join(", ")}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
