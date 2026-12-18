// The crack pattern of a pane hit at one point, as a list of shards.
//
// Radial cracks leave the impact point and fork on the way out. Between each pair of neighbours, ring
// cracks cross at their own distances: close together around the impact, where they make the web of
// small pieces, then few and slanted, so the pane further out breaks into long pointed shards. Every
// shard is the piece between two radial cracks and two rings, clipped to the pane.
//
// Space: CSS px from the pane's centre, y up.

// How long the cracks take to reach the pane's far corner
export const CRACK_TIME = 0.13;

// 0 up to `from`, 1 from `to`, easing in and out between
export const smooth = (from, to, x) => {
  const t = Math.min(Math.max((x - from) / (to - from), 0), 1);
  return t * t * (3 - 2 * t);
};

// When the crack along an edge (a corner's `edge`) reaches a point, in seconds after the blow, on a pane
// hit at `impact` whose far corner is `far` from it. The shaders work out the same (js/room.js,
// `crackArrives`).
export const reaches = (point, edge, impact, far) =>
  (CRACK_TIME * (Math.hypot(point.x - impact.x, point.y - impact.y) / far) ** 1.3) / edge.speed + edge.delay;

// A radial crack: a line leaving `origin` at `angle`, bending a little at its kinks. Points on it are
// named by `s`, their distance from the impact along the line. Both shards on either side of the crack
// take their corners from at(s) with the same numbers, so their edges match exactly.
class Crack {
  constructor(origin, angle, s0, end, unit, rand) {
    this.x = origin.x;
    this.y = origin.y;
    this.cos = Math.cos(angle);
    this.sin = Math.sin(angle);
    this.s0 = s0;
    // How fast it runs compared with the others, so the star grows unevenly
    this.speed = 0.84 + rand() * 0.32;
    // Kinks: where the crack bends, and how far it has drifted sideways there
    this.kinks = [{ s: s0, drift: 0 }];
    let s = s0;
    let drift = 0;
    while (s < end) {
      const step = (16 * unit + 0.2 * s) * (0.6 + rand() * 0.9);
      s += step;
      drift += (rand() * 2 - 1) * step * 0.05;
      this.kinks.push({ s, drift });
    }
    // Every s a shard has a corner at: the kinks, plus the ends of the rings on both sides
    this.marks = new Set(this.kinks.map((kink) => kink.s));
  }

  at(s) {
    const { kinks } = this;
    let i = 1;
    while (i < kinks.length - 1 && kinks[i].s < s) i++;
    const a = kinks[i - 1];
    const b = kinks[i];
    const drift = a.drift + ((b.drift - a.drift) * (s - a.s)) / (b.s - a.s);
    const along = s - this.s0;
    return { x: this.x + this.cos * along - this.sin * drift, y: this.y + this.sin * along + this.cos * drift };
  }

  // The corners strictly between two points of the crack, going outwards
  between(from, to) {
    if (!this.sorted || this.sorted.length !== this.marks.size) this.sorted = [...this.marks].sort((a, b) => a - b);
    return this.sorted.filter((s) => s > from && s < to);
  }
}

// Cuts a polygon by the half-plane where inside(point) holds. Each corner carries the crack its outgoing
// edge runs along; the new edge along the cut is the pane's border. The two shards that share a cut edge
// walk it in opposite directions, so the crossing is always worked out from the same end: both get the
// very same point.
function clip(corners, inside, cross) {
  const out = [];
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % corners.length];
    const inA = inside(a);
    const inB = inside(b);
    if (inA) out.push(a);
    if (inA !== inB) {
      const swap = a.x > b.x || (a.x === b.x && a.y > b.y);
      out.push({ ...(swap ? cross(b, a) : cross(a, b)), edge: inA ? BORDER : a.edge });
    }
  }
  return out;
}

const BORDER = { crack: 0, speed: 1, delay: 0 };

export function crackPattern({ width, height, impact, rand }) {
  // Sizes below are for a pane 900px tall and scale with it
  const unit = height / 900;
  const hw = width / 2;
  const hh = height / 2;
  const far = Math.max(
    ...[-hw, hw].flatMap((x) => [-hh, hh].map((y) => Math.hypot(x - impact.x, y - impact.y))),
  );
  // The last ring lies outside the pane wherever the impact is
  const end = far * 1.32;

  // The cracks that leave the impact point
  const count = 16 + Math.floor(rand() * 5);
  const turn = rand() * Math.PI * 2;
  const primaries = Array.from({ length: count }, (_, i) => {
    const angle = turn + ((i + (rand() - 0.5) * 0.7) / count) * Math.PI * 2;
    return new Crack(impact, angle, 0, end, unit, rand);
  });

  // Each sector between two cracks (a, then b anticlockwise) grows outwards ring by ring
  const pieces = [];
  const sectors = primaries.map((a, i) => ({ a, b: primaries[(i + 1) % count], sa: 0, sb: 0, inner: null }));
  while (sectors.length) {
    let { a, b, sa, sb, inner } = sectors.pop();
    // How wide this sector lets its shards get before it forks
    const patience = 0.75 + rand() * 0.6;
    for (;;) {
      const s = (sa + sb) / 2;
      // 0 in the web around the impact, 1 out where the long shards are
      const out = smooth(90 * unit, 380 * unit, s);
      const step = (6 * unit + 0.34 * s) * (1 + 2.6 * out) * (0.7 + rand() * 0.8);
      // Some of the long shards run all the way to the pane's border
      const last = s + step >= far * 1.02 || rand() < out * 0.22;
      let sa1 = end;
      let sb1 = end;
      if (!last) {
        // The ring's two ends sit at different distances, so rings don't line up across cracks, and
        // further out they cut the shards at a slant
        const slant = 0.08 + 0.15 * out;
        sa1 = Math.max((s + step) * (1 - slant + rand() * slant * 2), sa + step * 0.45);
        sb1 = Math.max((s + step) * (1 - slant + rand() * slant * 2), sb + step * 0.45);
      }
      const pa = a.at(sa1);
      const pb = b.at(sb1);
      const chord = Math.hypot(pb.x - pa.x, pb.y - pa.y);
      // Rings appear a moment after the radial cracks they join
      const ring = { crack: 1, speed: (a.speed + b.speed) / 2, delay: 0.012 + rand() * 0.034 };
      const fork = !last && chord > (22 * unit + 0.115 * (s + step)) * patience;
      const points = [pa, pb];
      if (fork || chord > 44 * unit) {
        // A corner part-way along the ring, pushed out a little: where a new crack starts, or just a bend
        const t = 0.38 + rand() * 0.24;
        const x = pa.x + (pb.x - pa.x) * t;
        const y = pa.y + (pb.y - pa.y) * t;
        const reach = Math.hypot(x - impact.x, y - impact.y);
        const push = (chord * (fork ? rand() * 0.06 : rand() * 0.065 - 0.015)) / reach;
        points.splice(1, 0, { x: x + (x - impact.x) * push, y: y + (y - impact.y) * push });
      }
      const outer = { points, edge: ring };
      pieces.push({ a, b, sa, sb, sa1, sb1, inner, outer });
      a.marks.add(sa1);
      b.marks.add(sb1);
      if (last) break;
      if (fork) {
        const mid = points[1];
        const reach = Math.hypot(mid.x - impact.x, mid.y - impact.y);
        const angle = Math.atan2(mid.y - impact.y, mid.x - impact.x) + (rand() - 0.5) * 0.1;
        const crack = new Crack(mid, angle, reach, end, unit, rand);
        sectors.push({ a, b: crack, sa: sa1, sb: reach, inner: { points: [pa, mid], edge: ring } });
        sectors.push({ a: crack, b, sa: reach, sb: sb1, inner: { points: [mid, pb], edge: ring } });
        break;
      }
      sa = sa1;
      sb = sb1;
      inner = outer;
    }
  }

  // Each piece's outline, anticlockwise: out along a, across the outer ring, back along b, across the
  // inner ring. Every corner carries the crack its outgoing edge runs along.
  const sides = [
    [(p) => p.x >= -hw, (a, b) => ({ x: -hw, y: a.y + ((b.y - a.y) * (-hw - a.x)) / (b.x - a.x) })],
    [(p) => p.x <= hw, (a, b) => ({ x: hw, y: a.y + ((b.y - a.y) * (hw - a.x)) / (b.x - a.x) })],
    [(p) => p.y >= -hh, (a, b) => ({ x: a.x + ((b.x - a.x) * (-hh - a.y)) / (b.y - a.y), y: -hh })],
    [(p) => p.y <= hh, (a, b) => ({ x: a.x + ((b.x - a.x) * (hh - a.y)) / (b.y - a.y), y: hh })],
  ];
  const shards = [];
  for (const { a, b, sa, sb, sa1, sb1, inner, outer } of pieces) {
    const alongA = { crack: 1, speed: a.speed, delay: 0 };
    const alongB = { crack: 1, speed: b.speed, delay: 0 };
    let corners = [];
    for (const s of [sa, ...a.between(sa, sa1)]) corners.push({ ...a.at(s), edge: alongA });
    for (const point of outer.points.slice(0, -1)) corners.push({ ...point, edge: outer.edge });
    for (const s of [sb1, ...b.between(sb, sb1).reverse()]) corners.push({ ...b.at(s), edge: alongB });
    // At the impact point the two cracks meet, and there's no inner ring
    if (inner) for (const point of inner.points.slice(1).reverse()) corners.push({ ...point, edge: inner.edge });
    for (const [inside, cross] of sides) corners = clip(corners, inside, cross);
    if (corners.length < 3) continue;

    let area = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < corners.length; i++) {
      const p = corners[i];
      const q = corners[(i + 1) % corners.length];
      const w = p.x * q.y - q.x * p.y;
      area += w;
      cx += (p.x + q.x) * w;
      cy += (p.y + q.y) * w;
    }
    area /= 2;
    if (area < 0.25) continue;
    shards.push({
      corners,
      area,
      centre: { x: cx / (6 * area), y: cy / (6 * area) },
      atBorder: corners.some((corner) => corner.edge === BORDER),
    });
  }
  return { shards, far, unit };
}
