// How shards of glass come down on a floor.
//
// Every shard is a rigid flat plate: it has a place, a way it's turned, a speed and a spin. It hangs in
// the pane until it's let go, then falls. Where one of its corners meets the floor it's stopped there,
// thrown back a little if it came down hard, and held by friction, so a shard lands on a corner, tips
// over, slides and comes to lie flat. A shard that has come to rest raises the floor under it by its own
// thickness, and a shard coming down lands on a floor as high as the highest glass under it: on top of
// what lies there instead of inside it, up to a few layers (rigid plates that can't lean on each other
// would pile up far higher than glass does). Shards in the air pass through each other.
//
// Space: px, with any three directions at right angles for the floor: `up` (its normal), `right` and
// `into`. Times in seconds. No three.js in here.

import { smooth } from './cracks.js';

// How long a step of the fall is, and how many steps back a shard's place is kept
const STEP = 1 / 240;
const KEPT = 6;

// A shard is thrown back with this share of the speed it lands with, if it lands faster than BOUNCE_FROM
// px/s (times `unit`); glass on a hard floor
const BOUNCE = 0.3;
const BOUNCE_FROM = 70;
const FRICTION = 0.45;
// No shard turns faster than this, in radians/s
const SPIN = 45;
// A shard is at rest once it has moved slower than this (px/s, times `unit`) and turned slower than
// this (radians/s) for REST seconds, on the floor
const SLOW = 22;
const STILL = 0.5;
const REST = 0.12;
// A point touches the floor from this far above it (px, times `unit`); at most this many points of a
// shard touch at once; and how many times a step goes over them
const NEAR = 0.4;
const MOST = 48;
const PASSES = 8;
// Glass doesn't stay up on a corner or an edge: one that has stood on the floor for this long (seconds)
// is tipped over the way it leans, this hard (radians/s²)
const STANDS = 0.4;
const TIPS = 30;
// How fast a shard's floor rises as it comes over glass that lies there (px/s, times `unit`)
const CLIMB = 240;
// How many layers of glass the floor under a shard can be raised by
const LAYERS = 2;
// A landing harder than this (px/s, times `unit`) is told to whoever listens, at most this often per shard
const HEARD_FROM = 140;
const HEARD_EVERY = 0.07;

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// `shards`: for each, its outline in the pane (`corners`, {x, y}, around `centre`, its centre of mass),
// the `radius` it fits in, when it cracks (`cracked`) and is let go (`release`), how it tips
// as it cracks (`tip`: axis × angle, in the pane), and the `velocity` and `spin` (axis × radians/s) it's
// let go with. The pane is the plane z = 0 and the glass `thick`; `origin` is a point of the floor;
// `gravity` a vector; `unit` is 1 on a viewport 900px tall. `reach(across, radius)` is how far into the
// room the centre of a shard may come to lie.
//
// Returns the fall: `advance(seconds)` takes it to a time, `write(data, seconds, shutter)` fills in every
// shard's place and turn at that time and `shutter` earlier (16 numbers each: x, y, z, 0, a quaternion,
// and the same again for earlier), `moving()` counts the shards still on their way, `settle()` puts
// everything to rest where it is, and `hits` collects the landings since it was last emptied
// ({ shard, speed, first, x }).
export function createTumble({ shards, up, right, into, origin, gravity, thick, unit, reach }) {
  const count = shards.length;
  const half = thick / 2;
  const floor = dot(up, origin);
  const acrossOf = dot(right, origin);
  const depthOf = dot(into, origin);

  const HELD = 0;
  const LOOSE = 1;
  const RESTING = 2;
  const state = new Uint8Array(count);
  const x = new Float64Array(count * 3);
  const q = new Float64Array(count * 4);
  const v = new Float64Array(count * 3);
  const w = new Float64Array(count * 3);
  const quiet = new Float32Array(count);
  const standing = new Float32Array(count);
  const heardAt = new Float32Array(count).fill(-1);
  const landed = new Uint8Array(count);
  const slips = new Uint8Array(count);
  // 1 / mass, and the inverse of how hard the plate is to turn about its own axes (x, y in the plate,
  // z through it): xx, xy, yy, zz
  const light = new Float64Array(count);
  const easy = new Float64Array(count * 4);
  const local = shards.map(({ corners, centre }) => corners.map((corner) => [corner.x - centre.x, corner.y - centre.y]));
  // Where a shard looks for glass lying under it: at its corners, halfway along its edges and in its
  // middle. And how high its floor is for that glass.
  const probes = local.map((points) => [
    ...points,
    ...points.map(([px, py], k) => [(px + points[(k + 1) % points.length][0]) / 2, (py + points[(k + 1) % points.length][1]) / 2]),
    [0, 0],
  ]);
  const level = new Float32Array(count);

  shards.forEach((shard, i) => {
    const points = local[i];
    // A plate's second moments, from its outline
    let area = 0;
    let yy = 0;
    let xx = 0;
    let xy = 0;
    points.forEach(([ax, ay], k) => {
      const [bx, by] = points[(k + 1) % points.length];
      const cross = ax * by - bx * ay;
      area += cross / 2;
      yy += (cross * (ay * ay + ay * by + by * by)) / 12;
      xx += (cross * (ax * ax + ax * bx + bx * bx)) / 12;
      xy += (cross * (ax * by + 2 * ax * ay + 2 * bx * by + bx * ay)) / 24;
    });
    area = Math.abs(area) || 1;
    // No sliver turns as if it had no width
    const least = area * (2.5 * unit) ** 2;
    yy = Math.max(Math.abs(yy), least);
    xx = Math.max(Math.abs(xx), least);
    xy = Math.sign(xy) * Math.min(Math.abs(xy), Math.sqrt(xx * yy) * 0.9);
    const det = yy * xx - xy * xy;
    light[i] = 1 / area;
    easy.set([xx / det, xy / det, yy / det, 1 / (xx + yy)], i * 4);
    x.set([shard.centre.x, shard.centre.y, -half], i * 3);
    q[i * 4 + 3] = 1;
  });

  // The floor's height where glass lies on it, in squares
  const cell = 8 * unit;
  const reachAcross = Math.max(...shards.map((shard) => Math.abs(shard.centre.x))) * 3 + 200 * unit;
  const reachInto = Math.max(...shards.map((shard) => Math.abs(shard.centre.y))) * 2;
  const cols = Math.ceil((reachAcross * 2) / cell);
  const rows = Math.ceil((reachInto * 4.5) / cell);
  const heights = new Float32Array(cols * rows);
  const squareOf = (across, depth) => {
    const col = Math.floor((across + reachAcross) / cell);
    const row = Math.floor((depth + reachInto) / cell);
    return col < 0 || col >= cols || row < 0 || row >= rows ? -1 : row * cols + col;
  };
  const ground = (px, py, pz) => {
    const square = squareOf(px * right[0] + py * right[1] + pz * right[2] - acrossOf, px * into[0] + py * into[1] + pz * into[2] - depthOf);
    return square < 0 ? 0 : heights[square];
  };

  // A shard's place at each of the last steps, newest at `head`
  const ring = Array.from({ length: KEPT }, () => new Float32Array(count * 7));
  let head = 0;
  let time = 0;
  const hits = [];

  // The plate's turn as a matrix (m), and a vector through the inverse of how hard it is to turn (out)
  const m = new Float64Array(9);
  const out = new Float64Array(3);
  // The points touching, five numbers each: the place from the shard's centre, the speed to leave the
  // floor with, and how hard the floor has pushed there
  const at = new Float64Array(MOST * 5);
  const matrix = (o) => {
    const [a, b, c, d] = [q[o], q[o + 1], q[o + 2], q[o + 3]];
    m[0] = 1 - 2 * (b * b + c * c);
    m[1] = 2 * (a * b - c * d);
    m[2] = 2 * (a * c + b * d);
    m[3] = 2 * (a * b + c * d);
    m[4] = 1 - 2 * (a * a + c * c);
    m[5] = 2 * (b * c - a * d);
    m[6] = 2 * (a * c - b * d);
    m[7] = 2 * (b * c + a * d);
    m[8] = 1 - 2 * (a * a + b * b);
  };
  const turned = (i, tx, ty, tz) => {
    const o = i * 4;
    const bx = m[0] * tx + m[3] * ty + m[6] * tz;
    const by = m[1] * tx + m[4] * ty + m[7] * tz;
    const bz = m[2] * tx + m[5] * ty + m[8] * tz;
    const ex = easy[o] * bx + easy[o + 1] * by;
    const ey = easy[o + 1] * bx + easy[o + 2] * by;
    const ez = easy[o + 3] * bz;
    out[0] = m[0] * ex + m[1] * ey + m[2] * ez;
    out[1] = m[3] * ex + m[4] * ey + m[5] * ez;
    out[2] = m[6] * ex + m[7] * ey + m[8] * ez;
  };

  const keep = (i, slot) => {
    slot.set([x[i * 3], x[i * 3 + 1], x[i * 3 + 2], q[i * 4], q[i * 4 + 1], q[i * 4 + 2], q[i * 4 + 3]], i * 7);
  };
  for (const slot of ring) for (let i = 0; i < count; i++) keep(i, slot);

  // A shard comes to rest: it lies on whatever glass is under it, and the floor under it is now its top
  const rest = (i) => {
    state[i] = RESTING;
    v.fill(0, i * 3, i * 3 + 3);
    w.fill(0, i * 3, i * 3 + 3);
    matrix(i * 4);
    const o = i * 3;
    const outline = local[i].map(([lx, ly]) => {
      const px = x[o] + m[0] * lx + m[1] * ly;
      const py = x[o + 1] + m[3] * lx + m[4] * ly;
      const pz = x[o + 2] + m[6] * lx + m[7] * ly;
      return [px * right[0] + py * right[1] + pz * right[2] - acrossOf, px * into[0] + py * into[1] + pz * into[2] - depthOf];
    });
    const squares = [];
    const [a0, a1] = [Math.min(...outline.map((p) => p[0])), Math.max(...outline.map((p) => p[0]))];
    const [b0, b1] = [Math.min(...outline.map((p) => p[1])), Math.max(...outline.map((p) => p[1]))];
    for (let b = b0; b <= b1; b += cell) {
      for (let a = a0; a <= a1; a += cell) {
        let inside = false;
        for (let k = 0, j = outline.length - 1; k < outline.length; j = k++) {
          const [ax, ay] = outline[k];
          const [bx, by] = outline[j];
          if (ay > b !== by > b && a < ((bx - ax) * (b - ay)) / (by - ay) + ax) inside = !inside;
        }
        const square = inside ? squareOf(a, b) : -1;
        if (square >= 0) squares.push(square);
      }
    }
    // Lying flat, it isn't left inside glass it didn't find under it
    const flat = Math.abs(m[2] * up[0] + m[5] * up[1] + m[8] * up[2]) > 0.97;
    const bottom = x[o] * up[0] + x[o + 1] * up[1] + x[o + 2] * up[2] - floor - half;
    const most = Math.min(squares.reduce((top, square) => Math.max(top, heights[square]), 0), LAYERS * thick);
    // No two shards lie at exactly the same height, so where they overlap one is on top
    const lift = (flat ? Math.max(most - bottom, 0) : 0) + (i % 97) * 0.008 * unit;
    x[o] += up[0] * lift;
    x[o + 1] += up[1] * lift;
    x[o + 2] += up[2] * lift;
    for (const square of squares) heights[square] = Math.max(heights[square], bottom + thick);
    for (const slot of ring) keep(i, slot);
  };

  const step = () => {
    time += STEP;
    head = (head + 1) % KEPT;
    const slot = ring[head];
    for (let i = 0; i < count; i++) {
      if (state[i] === RESTING) continue;
      const shard = shards[i];
      const o = i * 3;
      const p = i * 4;
      if (state[i] === HELD) {
        // In the pane, tipped a little once it has cracked
        const tipped = smooth(shard.cracked, shard.cracked + 0.014, time);
        const angle = Math.hypot(shard.tip[0], shard.tip[1]) * tipped;
        const by = angle > 0 ? Math.sin(angle / 2) / Math.hypot(shard.tip[0], shard.tip[1]) : 0;
        q[p] = shard.tip[0] * by;
        q[p + 1] = shard.tip[1] * by;
        q[p + 2] = 0;
        q[p + 3] = Math.cos(angle / 2);
        if (time < shard.release) {
          keep(i, slot);
          continue;
        }
        state[i] = LOOSE;
        v.set(shard.velocity, o);
        w.set(shard.spin, o);
      }

      v[o] += gravity[0] * STEP;
      v[o + 1] += gravity[1] * STEP;
      v[o + 2] += gravity[2] * STEP;
      matrix(p);
      const facing = m[2] * up[0] + m[5] * up[1] + m[8] * up[2];
      // Its floor: the highest glass under it, which it climbs onto within a few steps. One standing on
      // the floor keeps the floor it has: a corner going on and off the glass there would throw it up.
      if (!standing[i]) {
        let under = 0;
        for (const [lx, ly] of probes[i]) {
          under = Math.max(under, ground(x[o] + m[0] * lx + m[1] * ly, x[o + 1] + m[3] * lx + m[4] * ly, x[o + 2] + m[6] * lx + m[7] * ly));
        }
        level[i] = Math.min(under, LAYERS * thick, level[i] + CLIMB * unit * STEP);
      }
      // Where it touches: each point's place from the shard's centre, and how fast it has to leave the
      // floor (thrown back if it came down hard)
      let touching = 0;
      let lowest = 0;
      let hardest = 0;
      for (const [lx, ly] of local[i]) {
        const rx = m[0] * lx + m[1] * ly;
        const ry = m[3] * lx + m[4] * ly;
        const rz = m[6] * lx + m[7] * ly;
        const px = x[o] + rx;
        const py = x[o + 1] + ry;
        const pz = x[o + 2] + rz;
        const high = px * up[0] + py * up[1] + pz * up[2] - floor - half - level[i];
        lowest = Math.min(lowest, high);
        if (high > NEAR * unit || touching === MOST) continue;
        const down = -(
          (v[o] + w[o + 1] * rz - w[o + 2] * ry) * up[0] +
          (v[o + 1] + w[o + 2] * rx - w[o] * rz) * up[1] +
          (v[o + 2] + w[o] * ry - w[o + 1] * rx) * up[2]
        );
        hardest = Math.max(hardest, down);
        at.set([rx, ry, rz, down > BOUNCE_FROM * unit ? BOUNCE * down : 0, 0], touching * 5);
        touching++;
      }
      for (let pass = 0; pass < PASSES; pass++) {
        for (let k = 0; k < touching; k++) {
          const rx = at[k * 5];
          const ry = at[k * 5 + 1];
          const rz = at[k * 5 + 2];
          // Stopped along the floor's normal, or thrown back: the floor only ever pushes
          let cx = v[o] + w[o + 1] * rz - w[o + 2] * ry;
          let cy = v[o + 1] + w[o + 2] * rx - w[o] * rz;
          let cz = v[o + 2] + w[o] * ry - w[o + 1] * rx;
          const leaving = cx * up[0] + cy * up[1] + cz * up[2];
          turned(i, ry * up[2] - rz * up[1], rz * up[0] - rx * up[2], rx * up[1] - ry * up[0]);
          const give = light[i] + (out[1] * rz - out[2] * ry) * up[0] + (out[2] * rx - out[0] * rz) * up[1] + (out[0] * ry - out[1] * rx) * up[2];
          const pushed = Math.max(at[k * 5 + 4] + (at[k * 5 + 3] - leaving) / give, 0);
          const push = pushed - at[k * 5 + 4];
          at[k * 5 + 4] = pushed;
          v[o] += up[0] * push * light[i];
          v[o + 1] += up[1] * push * light[i];
          v[o + 2] += up[2] * push * light[i];
          w[o] += out[0] * push;
          w[o + 1] += out[1] * push;
          w[o + 2] += out[2] * push;
          if (push <= 0) continue;
          // Held by friction along the floor
          cx = v[o] + w[o + 1] * rz - w[o + 2] * ry;
          cy = v[o + 1] + w[o + 2] * rx - w[o] * rz;
          cz = v[o + 2] + w[o] * ry - w[o + 1] * rx;
          const still = cx * up[0] + cy * up[1] + cz * up[2];
          let sx = cx - up[0] * still;
          let sy = cy - up[1] * still;
          let sz = cz - up[2] * still;
          const slide = Math.hypot(sx, sy, sz);
          if (slide < 1e-4) continue;
          sx /= slide;
          sy /= slide;
          sz /= slide;
          turned(i, ry * sz - rz * sy, rz * sx - rx * sz, rx * sy - ry * sx);
          const slip = light[i] + (out[1] * rz - out[2] * ry) * sx + (out[2] * rx - out[0] * rz) * sy + (out[0] * ry - out[1] * rx) * sz;
          const drag = Math.min(FRICTION * (slips[i] ? 0.1 : 1) * push, slide / slip);
          v[o] -= sx * drag * light[i];
          v[o + 1] -= sy * drag * light[i];
          v[o + 2] -= sz * drag * light[i];
          w[o] -= out[0] * drag;
          w[o + 1] -= out[1] * drag;
          w[o + 2] -= out[2] * drag;
        }
      }

      // Not past where it may lie: a shard in the air is slowed before it gets there, with room left to
      // fall over; one on the floor is stopped at it, and slips instead of leaning on nothing
      const depth = x[o] * into[0] + x[o + 1] * into[1] + x[o + 2] * into[2] - depthOf;
      const across = x[o] * right[0] + x[o + 1] * right[1] + x[o + 2] * right[2] - acrossOf;
      const inwards = v[o] * into[0] + v[o + 1] * into[1] + v[o + 2] * into[2];
      const stopped = inwards > 0 && depth > reach(across, shard.radius) - (touching ? 0 : shard.radius);
      if (stopped) {
        const sideways = v[o] * right[0] + v[o + 1] * right[1] + v[o + 2] * right[2];
        for (let k = 0; k < 3; k++) v[o + k] -= (into[k] * inwards + right[k] * sideways) * 0.2;
      }
      slips[i] = stopped && touching ? 1 : 0;
      // What lies rocking on the floor loses its turn; what stands on a corner or an edge is free to
      // fall over, and what flies turns on
      const turning = Math.hypot(w[o], w[o + 1], w[o + 2]);
      const calm = (1 - (touching > 2 ? (turning < 2 ? 24 : 5) : touching ? 0.8 : 0.15) * STEP) * Math.min(1, SPIN / (turning || 1));
      w[o] *= calm;
      w[o + 1] *= calm;
      w[o + 2] *= calm;
      // Standing: turned about the line where its face meets the floor, so the face that looks up
      // comes down to lie up
      standing[i] = touching && Math.abs(facing) < 0.9 ? standing[i] + STEP : 0;
      if (standing[i] > STANDS) {
        const side = facing < 0 ? -1 : 1;
        const [nx, ny, nz] = [m[2] * side, m[5] * side, m[8] * side];
        const ax = ny * up[2] - nz * up[1];
        const ay = nz * up[0] - nx * up[2];
        const az = nx * up[1] - ny * up[0];
        const by = (TIPS * STEP) / (Math.hypot(ax, ay, az) || 1);
        w[o] += ax * by;
        w[o + 1] += ay * by;
        w[o + 2] += az * by;
      }

      // Out of the floor, and on
      const lift = Math.max(-lowest - NEAR * unit * 0.5, 0) * 0.8;
      x[o] += v[o] * STEP + up[0] * lift;
      x[o + 1] += v[o + 1] * STEP + up[1] * lift;
      x[o + 2] += v[o + 2] * STEP + up[2] * lift;
      const [a, b, c, d] = [q[p], q[p + 1], q[p + 2], q[p + 3]];
      const by = STEP / 2;
      q[p] = a + by * (w[o] * d + w[o + 1] * c - w[o + 2] * b);
      q[p + 1] = b + by * (w[o + 1] * d + w[o + 2] * a - w[o] * c);
      q[p + 2] = c + by * (w[o + 2] * d + w[o] * b - w[o + 1] * a);
      q[p + 3] = d + by * (-w[o] * a - w[o + 1] * b - w[o + 2] * c);
      const size = Math.hypot(q[p], q[p + 1], q[p + 2], q[p + 3]);
      for (let k = 0; k < 4; k++) q[p + k] /= size;
      keep(i, slot);

      if (hardest > HEARD_FROM * unit && time - heardAt[i] > HEARD_EVERY) {
        hits.push({ shard: i, speed: hardest, first: !landed[i], x: x[o] });
        heardAt[i] = time;
        landed[i] = 1;
      }
      const slow = Math.hypot(v[o], v[o + 1], v[o + 2]) < SLOW * unit && Math.hypot(w[o], w[o + 1], w[o + 2]) < STILL;
      // At rest once it lies still on three points, flat or nearly; a shard too small to see how it
      // lies, as soon as it's slow
      const lying = touching > 2 && Math.abs(m[2] * up[0] + m[5] * up[1] + m[8] * up[2]) > 0.9;
      quiet[i] = (lying || (touching && shard.radius < 5 * unit)) && slow ? quiet[i] + STEP : 0;
      if (quiet[i] > REST) rest(i);
    }
  };

  return {
    hits,

    advance(seconds) {
      while (time + STEP <= seconds + 1e-9) step();
    },

    // How many shards are loose and haven't come to rest
    moving() {
      let loose = 0;
      for (let i = 0; i < count; i++) if (state[i] === LOOSE) loose++;
      return loose;
    },

    settle() {
      for (let i = 0; i < count; i++) if (state[i] !== RESTING) rest(i);
    },

    write(data, seconds, shutter) {
      for (let part = 0; part < 2; part++) {
        // How many steps back, between two that were kept
        const back = Math.min(Math.max((time - seconds + part * shutter) / STEP, 0), KEPT - 1.001);
        const share = back % 1;
        const newer = ring[(head - Math.floor(back) + KEPT * 2) % KEPT];
        const older = ring[(head - Math.floor(back) - 1 + KEPT * 2) % KEPT];
        for (let i = 0; i < count; i++) {
          const from = i * 7;
          const to = i * 16 + part * 8;
          for (let k = 0; k < 3; k++) data[to + k] = newer[from + k] + (older[from + k] - newer[from + k]) * share;
          // The shorter way round between the two turns
          let same = 0;
          for (let k = 3; k < 7; k++) same += newer[from + k] * older[from + k];
          const sign = same < 0 ? -1 : 1;
          let size = 0;
          for (let k = 3; k < 7; k++) {
            const value = newer[from + k] + (older[from + k] * sign - newer[from + k]) * share;
            data[to + k + 1] = value;
            size += value * value;
          }
          size = Math.sqrt(size) || 1;
          for (let k = 4; k < 8; k++) data[to + k] /= size;
        }
      }
    },
  };
}
