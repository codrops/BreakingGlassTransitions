// The cracks of a pane of laminated glass hit at one point, as a list of pieces.
//
// Laminated glass is two panes with a film of plastic between them. A blow cracks it into a spider's
// web: long cracks run out from the blow, and cracks that go around it cross from one long crack to the
// next, ring after ring. The pieces are small at the blow and larger further out, and none of them
// falls: they all stay stuck to the film.
//
// The pane is worked out sector by sector, like the tempered one (js/dice.js): a sector is the strip
// between two neighbouring long cracks, cut into pieces where the rings cross it. Where a sector gets
// wide enough a new long crack starts in it, on a ring, and it goes on as two. Here the rings are the
// same for the whole pane: a sector ends its pieces on them, a little off each time, so a ring runs on
// across most long cracks and jumps at some.
//
// Space: CSS px from the pane's centre, y up.

import { Crack, firstSectors, paneAround, piecesOf } from './sectors.js';

// The most corners a piece can have (js/laminated.js draws every piece with this many)
export const CORNERS = 10;

// `unit` is 1 on a pane 900px tall. Returns the pieces (each an outline running anticlockwise, with its
// centre) and `far`, the distance from the blow to the pane's far corner.
export function webPattern({ width, height, impact, unit, rand }) {
  const pane = paneAround({ width, height, impact });
  const { far } = pane;

  // How wide a piece is (between two long cracks) and how long (from ring to ring) at a distance from
  // the blow: a few px there, a few cm further out
  const wide = (distance) => Math.min(4.5 * unit + 0.05 * distance, 30 * unit);
  const long = (distance) => Math.min(5 * unit + 0.12 * distance, 84 * unit);

  // The rings, from the blow outwards
  const rings = [unit * (6 + rand() * 3)];
  while (rings[rings.length - 1] < far + 60 * unit) {
    const last = rings[rings.length - 1];
    rings.push(last + long(last) * (0.82 + rand() * 0.36));
  }

  // A crack is never quite straight: every corner sits a little off its place, and the whole pattern
  // sways gently, in two sizes of wave
  const waves = [];
  for (const [length, swing] of [
    [600, 13],
    [210, 6],
  ]) {
    for (let i = 0; i < 3; i++) {
      const way = rand() * Math.PI * 2;
      const turn = (Math.PI * 2) / (length * unit * (0.75 + rand() * 0.5));
      waves.push({ kx: Math.cos(way) * turn, ky: Math.sin(way) * turn, phase: rand() * Math.PI * 2, by: (swing * unit) / 3, side: rand() * Math.PI * 2 });
    }
  }
  const place = (x, y, loose) => {
    let dx = 0;
    let dy = 0;
    for (const wave of waves) {
      const swing = Math.sin(x * wave.kx + y * wave.ky + wave.phase) * wave.by;
      dx += Math.cos(wave.side) * swing;
      dy += Math.sin(wave.side) * swing;
    }
    const around = rand() * Math.PI * 2;
    const off = rand() * loose;
    return { x: x + dx + Math.cos(around) * off, y: y + dy + Math.sin(around) * off };
  };
  const make = (crack, distance) => ({
    ...place(impact.x + crack.cos * distance, impact.y + crack.sin * distance, long(distance) * 0.1),
    distance,
  });

  const cells = [];
  const sectors = firstSectors(impact, 16 + Math.floor(rand() * 5), rand);

  while (sectors.length) {
    const sector = sectors.pop();
    const { a, b, span } = sector;
    // Where the pane ends in this sector
    const end = pane.reaches(a.angle, span) + 20 * unit;
    let { fromA, fromB } = sector;

    while (Math.min(fromA.distance, fromB.distance) < end) {
      const inner = Math.max(fromA.distance, fromB.distance);
      // The next ring far enough out; now and then a piece runs on to the one after
      let ring = rings.findIndex((at) => at > inner + long(inner) * 0.45);
      if (ring < 0) ring = rings.length - 1;
      if (ring > 2 && ring < rings.length - 1 && rand() < 0.1) ring += 1;
      const outer = Math.max(rings[ring], inner + long(inner) * 0.45);
      const length = long(outer);
      const gap = length * 0.34;
      const least = length * 0.4;
      const toA = a.corner(Math.max(outer + (rand() - 0.5) * 0.46 * length, fromA.distance + least), fromA.distance + least * 0.6, gap, make);
      const toB = b.corner(Math.max(outer + (rand() - 0.5) * 0.46 * length, fromB.distance + least), fromB.distance + least * 0.6, gap, make);
      const cell = { a, b, fromA, fromB, toA, toB, split: null };
      cells.push(cell);

      // How wide the sector may get before a new long crack starts in it
      if (outer * span > wide(outer) * (1.5 + rand() * 0.7)) {
        const share = 0.4 + rand() * 0.2;
        const crack = new Crack(a.angle + span * share);
        const along = toA.distance + (toB.distance - toA.distance) * share + rand() * 0.2 * length;
        cell.split = crack.corner(along, 0, gap, make);
        sectors.push({ a, b: crack, span: span * share, fromA: toA, fromB: cell.split });
        sectors.push({ a: crack, b, span: span * (1 - share), fromA: cell.split, fromB: toB });
        break;
      }
      fromA = toA;
      fromB = toB;
    }
  }

  return { pieces: piecesOf(cells, { width, height, most: CORNERS }), far };
}
