// The break of a pane of tempered glass hit at one point, as a list of pieces.
//
// Tempered glass doesn't crack into shards. The whole pane gives way at once, into small blunt pieces of
// about the same size. The cracks start at the blow and run outwards, splitting in two whenever there is
// room for another, with short cracks crossing from one to the next. Close to the blow the pieces are
// long splinters; further out they're nearly as wide as long.
//
// The pane is worked out sector by sector: a sector is the strip between two neighbouring cracks, cut
// into pieces by its own crossing cracks, each at a distance of its own. Where a sector gets wide enough
// a new crack starts in it, and it goes on as two. A piece's outline takes in the corners its neighbours
// leave on the cracks beside it, so the pieces fit without gaps.
//
// Space: CSS px from the pane's centre, y up.

import { Crack, firstSectors, paneAround, piecesOf } from './sectors.js';

// The most corners a piece can have (js/tempered.js draws every piece with this many)
export const CORNERS = 10;

// A crack whose corners are also kept in slots `gap` long: the whole pane has one `gap`, so a corner is
// looked for only in the slot of its distance and the two beside it
class SlottedCrack extends Crack {
  constructor(angle) {
    super(angle);
    this.slots = new Map();
  }

  // The corner at `distance`, or the one already there within `gap` of it and beyond `after`
  corner(distance, after, gap, make) {
    const slot = Math.floor(distance / gap);
    let found = null;
    for (let i = slot - 1; i <= slot + 1; i++) {
      const there = this.slots.get(i);
      if (there && Math.abs(there.distance - distance) < gap && (!found || Math.abs(there.distance - distance) < Math.abs(found.distance - distance))) {
        found = there;
      }
    }
    if (found) {
      if (found.distance > after) return found;
      // Too close to where the piece starts to end it there: go on past it
      return this.corner(found.distance + gap * 1.05, after, gap, make);
    }
    const corner = make(this, distance);
    this.slots.set(slot, corner);
    this.add(corner);
    return corner;
  }
}

// `size` is how wide a piece is, in px. Returns the pieces (each an outline running anticlockwise, with
// its centre and radius) and `far`, the distance from the blow to the pane's far corner.
export function dicePattern({ width, height, impact, size, rand }) {
  const pane = paneAround({ width, height, impact });

  // A crack is never quite straight: every corner sits a little off its place, and the whole pattern
  // sways gently, in two sizes of wave
  const waves = [];
  for (const [length, swing] of [
    [26, 0.62],
    [9.5, 0.3],
  ]) {
    for (let i = 0; i < 3; i++) {
      const way = rand() * Math.PI * 2;
      const turn = (Math.PI * 2) / (length * size * (0.75 + rand() * 0.5));
      waves.push({ kx: Math.cos(way) * turn, ky: Math.sin(way) * turn, phase: rand() * Math.PI * 2, by: (swing * size) / 3, side: rand() * Math.PI * 2 });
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
    ...place(impact.x + crack.cos * distance, impact.y + crack.sin * distance, size * 0.17),
    distance,
  });
  // How long a piece is for its width: a splinter at the blow, nearly square a few pieces out
  const stretch = (distance) => 1.14 + 2.1 * Math.exp(-distance / (6.5 * size));
  const gap = size * 0.3;

  const cells = [];
  const sectors = firstSectors(impact, 10 + Math.floor(rand() * 4), rand, SlottedCrack);

  while (sectors.length) {
    const sector = sectors.pop();
    const { a, b, span } = sector;
    // Where the pane ends in this sector
    const end = pane.reaches(a.angle, span) + size;
    // How wide the sector may get before a new crack starts in it
    const patience = size * (1.2 + rand() * 0.5);
    let { fromA, fromB } = sector;

    while (Math.min(fromA.distance, fromB.distance) < end) {
      const middle = (fromA.distance + fromB.distance) / 2;
      const length = size * stretch(middle) * (0.74 + rand() * 0.56);
      const wide = Math.max(middle + length, size) * span;
      // The crossing crack, slanted one way or the other
      const slant = (rand() - 0.5) * 0.9 * Math.min(wide, length);
      const least = length * 0.42;
      const toA = a.corner(Math.max(middle + length + slant, fromA.distance + least), fromA.distance + least * 0.6, gap, make);
      const toB = b.corner(Math.max(middle + length - slant, fromB.distance + least), fromB.distance + least * 0.6, gap, make);
      const cell = { a, b, fromA, fromB, toA, toB, split: null };
      cells.push(cell);

      if (wide > patience) {
        // A new crack starts on the crossing one, which bends outwards a little where it does
        const share = 0.4 + rand() * 0.2;
        const crack = new SlottedCrack(a.angle + span * share);
        const along = toA.distance + (toB.distance - toA.distance) * share + rand() * 0.3 * length;
        cell.split = crack.corner(along, 0, gap, make);
        sectors.push({ a, b: crack, span: span * share, fromA: toA, fromB: cell.split });
        sectors.push({ a: crack, b, span: span * (1 - share), fromA: cell.split, fromB: toB });
        break;
      }
      fromA = toA;
      fromB = toB;
    }
  }

  // The pieces, each with its radius: how far its farthest corner is from its centre
  const pieces = piecesOf(cells, { width, height, most: CORNERS }).map(({ corners, centre }) => {
    let radius = 0;
    for (const p of corners) radius = Math.max(radius, Math.hypot(p.x - centre.x, p.y - centre.y));
    return { corners, centre, radius };
  });
  return { pieces, far: pane.far };
}
