// What the patterns of the tempered and the laminated glass share (js/dice.js, js/web.js). Both work a
// pane out sector by sector: a sector is the strip between two neighbouring cracks that run out from the
// blow, and it's cut into cells by cracks crossing from one to the other. A cell's outline takes in the
// corners its neighbours leave on the cracks beside it, so the pieces fit without gaps.
//
// Space: CSS px from the pane's centre, y up.

// A crack running out from the blow at `angle`. Its corners are kept by their distance from the blow, so
// the two sectors beside it share them.
export class Crack {
  constructor(angle) {
    this.cos = Math.cos(angle);
    this.sin = Math.sin(angle);
    this.angle = angle;
    this.corners = [];
    this.sorted = null;
  }

  // The corner at `distance`, or the one already there within `gap` of it and beyond `after`
  corner(distance, after, gap, make) {
    let found = null;
    for (const there of this.corners) {
      const off = Math.abs(there.distance - distance);
      if (off < gap && (!found || off < Math.abs(found.distance - distance))) found = there;
    }
    if (found) {
      if (found.distance > after) return found;
      // Too close to where the piece starts to end it there: go on past it
      return this.corner(found.distance + gap * 1.05, after, gap, make);
    }
    const corner = make(this, distance);
    this.add(corner);
    return corner;
  }

  // Keeps a new corner on the crack
  add(corner) {
    this.corners.push(corner);
    this.sorted = null;
  }

  // The corners strictly between two distances, going outwards
  between(from, to) {
    if (!this.sorted) this.sorted = [...this.corners].sort((a, b) => a.distance - b.distance);
    return this.sorted.filter((corner) => corner.distance > from && corner.distance < to);
  }
}

// The pane around the blow: `far`, the distance from the blow to the pane's far corner, and
// `reaches(angle, span)`, how far the pane reaches from the blow in the sector that starts at `angle`
export function paneAround({ width, height, impact }) {
  const halfW = width / 2;
  const halfH = height / 2;
  const edges = [
    [halfW - impact.x, 1, 0],
    [halfW + impact.x, -1, 0],
    [halfH - impact.y, 0, 1],
    [halfH + impact.y, 0, -1],
  ];
  // How far the pane reaches from the blow in a direction
  const reach = (angle) => {
    const x = Math.cos(angle);
    const y = Math.sin(angle);
    let nearest = Infinity;
    for (const [room, nx, ny] of edges) {
      const along = x * nx + y * ny;
      if (along > 1e-6) nearest = Math.min(nearest, room / along);
    }
    return nearest;
  };
  const cornerAngles = [
    [halfW, halfH],
    [-halfW, halfH],
    [-halfW, -halfH],
    [halfW, -halfH],
  ].map(([x, y]) => ({ angle: Math.atan2(y - impact.y, x - impact.x), distance: Math.hypot(x - impact.x, y - impact.y) }));
  const far = Math.max(...cornerAngles.map((corner) => corner.distance));

  // As far as either of the sector's cracks, or a corner of the pane between them
  const reaches = (angle, span) => {
    let end = Math.max(reach(angle), reach(angle + span));
    for (const corner of cornerAngles) {
      const within = (((corner.angle - angle) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      if (within < span) end = Math.max(end, corner.distance);
    }
    return end;
  };
  return { far, reaches };
}

// The first `count` cracks, all from the blow itself, made as `Kind`, and the sectors between them
export function firstSectors(impact, count, rand, Kind = Crack) {
  const origin = { x: impact.x, y: impact.y, distance: 0 };
  const first = [];
  let turn = rand() * Math.PI * 2;
  for (let i = 0; i < count; i++) {
    first.push(new Kind(turn));
    turn += ((Math.PI * 2) / count) * (0.7 + rand() * 0.6);
  }
  // Their angles run once around: fit the last gap in
  const total = turn - first[0].angle;
  first.forEach((crack, i) => {
    const angle = first[0].angle + ((crack.angle - first[0].angle) / total) * Math.PI * 2;
    first[i] = new Kind(angle);
  });

  return first.map((crack, i) => {
    const next = first[(i + 1) % count];
    const span = i === count - 1 ? first[0].angle + Math.PI * 2 - crack.angle : next.angle - crack.angle;
    return { a: crack, b: next, span, fromA: origin, fromB: origin };
  });
}

// Cuts an outline by the half-plane where inside(point) holds
const cut = (outline, inside, cross) => {
  const kept = [];
  outline.forEach((p, i) => {
    const q = outline[(i + 1) % outline.length];
    const pIn = inside(p);
    if (pIn) kept.push(p);
    if (pIn !== inside(q)) kept.push(cross(p, q));
  });
  return kept;
};

// The pieces: each cell's outline with its neighbours' corners, cut to the pane, with `most` corners at
// most. A cell runs out along crack `a` from `fromA` to `toA`, across at `split` if a new crack starts
// there, and back along crack `b` from `toB` to `fromB`. A piece is an outline running anticlockwise
// (`corners`) and its `centre`.
export function piecesOf(cells, { width, height, most }) {
  const halfW = width / 2;
  const halfH = height / 2;
  const inside = [
    [(p) => p.x <= halfW, (p, q) => ({ x: halfW, y: p.y + ((q.y - p.y) * (halfW - p.x)) / (q.x - p.x) })],
    [(p) => p.x >= -halfW, (p, q) => ({ x: -halfW, y: p.y + ((q.y - p.y) * (-halfW - p.x)) / (q.x - p.x) })],
    [(p) => p.y <= halfH, (p, q) => ({ x: p.x + ((q.x - p.x) * (halfH - p.y)) / (q.y - p.y), y: halfH })],
    [(p) => p.y >= -halfH, (p, q) => ({ x: p.x + ((q.x - p.x) * (-halfH - p.y)) / (q.y - p.y), y: -halfH })],
  ];
  const pieces = [];
  for (const cell of cells) {
    let outline = [cell.fromA, ...cell.a.between(cell.fromA.distance, cell.toA.distance), cell.toA];
    if (cell.split) outline.push(cell.split);
    outline.push(cell.toB, ...cell.b.between(cell.fromB.distance, cell.toB.distance).reverse());
    if (cell.fromB !== cell.fromA) outline.push(cell.fromB);

    if (outline.some((p) => Math.abs(p.x) > halfW || Math.abs(p.y) > halfH)) {
      for (const [keeps, crosses] of inside) {
        outline = cut(outline, keeps, crosses);
        if (outline.length < 3) break;
      }
      if (outline.length < 3) continue;
    }
    // Rarely a piece has more corners than can be drawn: the one that changes its outline least goes
    while (outline.length > most) {
      let least = Infinity;
      let at = 0;
      outline.forEach((p, i) => {
        const o = outline[(i + outline.length - 1) % outline.length];
        const q = outline[(i + 1) % outline.length];
        const bend = Math.abs((p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x));
        if (bend < least) {
          least = bend;
          at = i;
        }
      });
      outline.splice(at, 1);
    }

    let area = 0;
    let x = 0;
    let y = 0;
    outline.forEach((p, i) => {
      const q = outline[(i + 1) % outline.length];
      const part = p.x * q.y - q.x * p.y;
      area += part;
      x += (p.x + q.x) * part;
      y += (p.y + q.y) * part;
    });
    area /= 2;
    if (area < 0.05) continue;
    pieces.push({ corners: outline, centre: { x: x / (6 * area), y: y / (6 * area) } });
  }
  return pieces;
}
