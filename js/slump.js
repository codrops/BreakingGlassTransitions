// How a pane of cracked laminated glass comes out of its frame.
//
// Once it's cracked all over, laminated glass can't hold itself up: it's a heavy blanket of small pieces
// stuck to a film. Here its frame lets go of it at the top corner on one side, then along the top and
// down both sides, while the bottom edge still holds. The sheet folds forwards over that edge under its
// own weight, as a windscreen cut free on three sides is folded down. Then the bottom lets go too and it
// drops.
//
// The sheet is a grid of points, each as heavy as the next, tied to its neighbours so that it can't
// stretch and resists being bent only a little, more the tighter the bend: the pieces jam against each
// other. Nothing swings back: the film soaks up every wobble. Behind the sheet is the wall it hangs on.
//
// Space: px from the pane's centre, x to the right, y up, z out of the wall. Times in seconds. The frame
// lets go on the right first. No three.js in here.

// How often the points' places are kept
export const RATE = 120;

// `height` px stand for `tall` metres, which sets how fast things fall. `eye` is how far away the viewer
// is, straight in front of the pane's centre: the sheet is followed until none of it is in view. The
// frame starts to let go at time 0.
//
// Returns the grid's size (`across` by `up` points, left to right and bottom to top), the points' places
// at every 1 / RATE of a second (`frames`, each a Float32Array of x, y, z per point) and how long it all
// takes.
export function slumpSheet({ width, height, tall, eye }) {
  const cell = height / 26;
  const across = Math.max(Math.round(width / cell), 6) + 1;
  const up = Math.round(height / cell) + 1;
  const count = across * up;
  const gravity = (9.81 / tall) * height;
  // How long the frame takes to let go along the top and down a side, when the far side starts, and
  // when the bottom lets go
  const alongTop = 0.14;
  const downSide = 0.5;
  const farSide = 0.1;
  const drops = 0.8;
  // The push a point gets out of the frame as it's let go (the dented pane springing back), in px/s
  const push = height * 1.0;

  const at = (i, j) => (j * across + i) * 3;
  const p = new Float64Array(count * 3);
  const before = new Float64Array(count * 3);
  const v = new Float64Array(count * 3);
  const heldUntil = new Float64Array(count).fill(-1);
  const letGo = new Uint8Array(count);
  for (let j = 0; j < up; j++) {
    for (let i = 0; i < across; i++) {
      const o = at(i, j);
      const x = -width / 2 + (i / (across - 1)) * width;
      const y = -height / 2 + (j / (up - 1)) * height;
      p[o] = x;
      p[o + 1] = y;
      // The frame holds the sheet's border: the top lets go from the right, each side from the top
      const fromTop = (height / 2 - y) / height;
      let until = -1;
      if (j === up - 1) until = ((width / 2 - x) / width) * alongTop;
      else if (i === across - 1) until = fromTop * downSide;
      else if (i === 0) until = farSide + fromTop * downSide;
      if (j === 0) until = drops;
      heldUntil[j * across + i] = until;
    }
  }

  // The ties: to the next point each way (no stretching), across each square (no skewing) and to the
  // point after next (bending)
  const ties = [];
  const tie = (a, b, give) => {
    const dx = p[a] - p[b];
    const dy = p[a + 1] - p[b + 1];
    ties.push(a, b, Math.hypot(dx, dy), give);
  };
  const STRETCH = 0;
  const SKEW = 2e-7;
  const BEND = 2.4e-5;
  for (let j = 0; j < up; j++) {
    for (let i = 0; i < across; i++) {
      if (i + 1 < across) tie(at(i, j), at(i + 1, j), STRETCH);
      if (j + 1 < up) tie(at(i, j), at(i, j + 1), STRETCH);
      if (i + 1 < across && j + 1 < up) {
        tie(at(i, j), at(i + 1, j + 1), SKEW);
        tie(at(i + 1, j), at(i, j + 1), SKEW);
      }
      if (i + 2 < across) tie(at(i, j), at(i + 2, j), BEND);
      if (j + 2 < up) tie(at(i, j), at(i, j + 2), BEND);
    }
  }

  const steps = 12;
  const dt = 1 / (RATE * steps);
  // The air a sheet has to push aside as it swings, for glass twice 3mm thick
  const air = 0.048 / height;
  const frames = [Float32Array.from(p)];
  let time = 0;
  const held = (n) => heldUntil[n] >= 0 && time < heldUntil[n];
  const inView = () => {
    for (let n = 0; n < count; n++) {
      const z = Math.min(p[n * 3 + 2], eye * 0.9);
      const near = eye / (eye - z);
      if (p[n * 3 + 1] * near > -height * 0.53 && Math.abs(p[n * 3] * near) < width * 0.53) return true;
    }
    return false;
  };

  while (frames.length < RATE * 3) {
    for (let step = 0; step < steps; step++) {
      time += dt;
      for (let n = 0; n < count; n++) {
        const o = n * 3;
        before[o] = p[o];
        before[o + 1] = p[o + 1];
        before[o + 2] = p[o + 2];
        if (held(n)) continue;
        if (heldUntil[n] >= 0 && !letGo[n]) {
          letGo[n] = 1;
          if (heldUntil[n] < drops) v[o + 2] += push;
        }
        const speed = Math.hypot(v[o], v[o + 1], v[o + 2]);
        const slowed = 1 / (1 + air * speed * dt);
        v[o] *= slowed;
        v[o + 1] = (v[o + 1] - gravity * dt) * slowed;
        v[o + 2] *= slowed;
        p[o] += v[o] * dt;
        p[o + 1] += v[o + 1] * dt;
        p[o + 2] += v[o + 2] * dt;
      }
      for (let t = 0; t < ties.length; t += 4) {
        const a = ties[t];
        const b = ties[t + 1];
        const heldA = held(a / 3);
        const heldB = held(b / 3);
        if (heldA && heldB) continue;
        const dx = p[a] - p[b];
        const dy = p[a + 1] - p[b + 1];
        const dz = p[a + 2] - p[b + 2];
        const length = Math.hypot(dx, dy, dz) || 1e-9;
        const weight = (heldA ? 0 : 1) + (heldB ? 0 : 1);
        const move = (length - ties[t + 2]) / (weight + ties[t + 3] / (dt * dt)) / length;
        if (!heldA) {
          p[a] -= dx * move;
          p[a + 1] -= dy * move;
          p[a + 2] -= dz * move;
        }
        if (!heldB) {
          p[b] += dx * move;
          p[b + 1] += dy * move;
          p[b + 2] += dz * move;
        }
      }
      for (let n = 0; n < count; n++) {
        const o = n * 3;
        // The wall
        if (p[o + 2] < 0) p[o + 2] = 0;
        v[o] = (p[o] - before[o]) / dt;
        v[o + 1] = (p[o + 1] - before[o + 1]) / dt;
        v[o + 2] = (p[o + 2] - before[o + 2]) / dt;
      }
      // The film soaks up wobbles: each point takes on a little of what its neighbours do. The new speeds
      // go into `before`, free by now, so every point reads its neighbours' old ones.
      for (let j = 0; j < up; j++) {
        for (let i = 0; i < across; i++) {
          const n = j * across + i;
          if (held(n)) continue;
          for (let c = 0; c < 3; c++) {
            let sum = 0;
            let among = 0;
            if (i > 0) (sum += v[at(i - 1, j) + c]), among++;
            if (i + 1 < across) (sum += v[at(i + 1, j) + c]), among++;
            if (j > 0) (sum += v[at(i, j - 1) + c]), among++;
            if (j + 1 < up) (sum += v[at(i, j + 1) + c]), among++;
            before[n * 3 + c] = v[n * 3 + c] + (sum / among - v[n * 3 + c]) * 0.06;
          }
        }
      }
      for (let n = 0; n < count; n++) {
        if (held(n)) continue;
        v[n * 3] = before[n * 3];
        v[n * 3 + 1] = before[n * 3 + 1];
        v[n * 3 + 2] = before[n * 3 + 2];
      }
    }
    frames.push(Float32Array.from(p));
    if (time > drops && !inView()) break;
  }
  return { across, up, frames, duration: (frames.length - 1) / RATE };
}
