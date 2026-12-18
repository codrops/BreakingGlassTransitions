// Tempered glass breaking: the layer over the current picture is a pane of safety glass. It's hit near
// the side you're going to, and in a few hundredths of a second the whole pane is cracked into thousands
// of small blunt pieces. The blow punches a hole; the rest stands for a moment, the picture still on it,
// then gives way from the hole outwards and pours down in clumps that come apart as they fall. The next
// picture lies underneath.
//
// js/dice.js works out the pieces. Here every piece is one instance of the same small mesh (a front, a
// back and the broken sides between them, with room for the most corners a piece can have), and the
// shaders move and light it: where a piece is at a given time follows from the numbers it carries (when
// its clump lets go, the clump's push and turn, when the piece leaves the clump, its own kick and spin),
// so one uniform, the time, drives it. The dust the break throws off is a second mesh, drawn as light
// only.
//
// Space is the stage's: CSS px from the viewport's centre, y up, z towards the viewer. Times in seconds.

import * as THREE from './three.webgpu.js';
import {
  Fn,
  attribute,
  cameraPosition,
  cross,
  dFdx,
  dFdy,
  dot,
  exp,
  floor,
  fract,
  length,
  max,
  min,
  mix,
  normalize,
  pow,
  reflect,
  select,
  sin,
  smoothstep,
  texture,
  uniform,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from './three.tsl.js';
import { CORNERS, dicePattern } from './dice.js';
import { seeded } from './random.js';
import { KEY, LAMP, SHADOW, WINDOW, constant, reflects, room, spin, wander } from './room.js';
import { CLINKS, FLOOR, between, createSound, oneOf } from './sound.js';
import { SHUTTER } from './stage.js';

// How wide a piece is, in px on a viewport 900px tall, and about how many pieces a large pane is cut
// into (on a larger viewport the pieces grow instead)
const DICE = 10;
const MOST = 16000;
// How long the cracks take to reach the pane's far corner, how long the cracked pane then stands, and
// how long the collapse takes to spread from the hole to the far corner
const CRACK_TIME = 0.05;
const HOLD = 0.14;
const SPREAD = 0.36;
// The height in metres the viewport stands for: with it, things fall as fast as they would on a pane
// that size
const PANE_HEIGHT = 1;
// As shares of the viewport's height: the glass's thickness, and the gap between the pane and the
// picture underneath (what its shadow shows)
const THICKNESS = 0.0058;
const GAP = 0.008;
// How wide a clump is, in pieces
const CLUMP = 5.5;
// How many clumps are heard landing
const HEARD = 22;
// The dust: specks thrown off by the blow, and specks shed as the pane comes down
const BLOWN = 260;
const SHED = 460;

// What each piece carries, four numbers at a time
const FIELDS = [
  'aCorners0', // its outline, two corners in each: x, y, x, y
  'aCorners1',
  'aCorners2',
  'aCorners3',
  'aCorners4',
  'aCentre', // its centre x, y; a random number; another
  'aClump', // its clump's centre x, y; when the clump lets go; how long after that the piece leaves it
  'aPush', // the clump's push x, y, z; how long its turn takes to start
  'aTurn', // the axis the clump turns around; how fast
  'aKick', // the piece's own push as it leaves x, y, z; how fast it spins
  'aSpin', // the axis it spins around; how light or dark its glass is (0 to 1)
  'aTilt', // how it tips as it cracks (axis × angle) x, y; how far its picture shifts x, y
];
const STRIDE = FIELDS.length * 4;
// Room for every piece a pane can be cut into, which can be a few more than MOST
const ROOM = Math.ceil(MOST * 1.4);

// The mesh every piece is drawn with. A vertex says which corner of the outline it sits on (-1: the
// centre), whether on the front (0) or the back (1), and which part it belongs to (0 front, 1 back,
// 2 side). The fronts come first, so the shadow can draw them alone.
function pieceMesh() {
  const position = [];
  const add = (corner, level, part) => position.push(corner, level, part) / 3 - 1;
  const each = (make) => Array.from({ length: CORNERS }, (_, corner) => make(corner));
  const frontCentre = add(-1, 0, 0);
  const front = each((corner) => add(corner, 0, 0));
  const backCentre = add(-1, 1, 1);
  const back = each((corner) => add(corner, 1, 1));
  const top = each((corner) => add(corner, 0, 2));
  const bottom = each((corner) => add(corner, 1, 2));
  const index = [];
  const next = (corner) => (corner + 1) % CORNERS;
  each((corner) => index.push(frontCentre, front[corner], front[next(corner)]));
  const fronts = index.length;
  each((corner) => index.push(backCentre, back[next(corner)], back[corner]));
  each((corner) => index.push(top[corner], bottom[corner], bottom[next(corner)], top[corner], bottom[next(corner)], top[next(corner)]));
  return {
    position: new THREE.BufferAttribute(new Float32Array(position), 3),
    index: new THREE.BufferAttribute(new Uint16Array(index), 1),
    fronts,
  };
}

// The pane's break for a viewport: the size of its pieces, where it's hit (on the right) and the pieces
function shape(width, height) {
  const rand = seeded(Math.floor(Math.random() * 2 ** 32));
  const size = Math.max(DICE * Math.min(Math.max(height / 900, 0.8), 1.4), Math.sqrt((width * height) / (MOST * 1.17)));
  const impact = { x: width * (0.3 + rand() * 0.12), y: (rand() - 0.5) * height * 0.56 };
  return { width, height, size, impact, rand, ...dicePattern({ width, height, impact, size, rand }) };
}

// Fills in the pieces' numbers and the dust's. Returns how many pieces there are, how long it takes
// until the last of them is out of sight and, for the sound, when each clump goes out of sight (`falls`:
// when, and where across the viewport from -1 on the left to 1 on the right).
function fill(data, dust, { pieces, far, size, impact, rand, width, height }, distance) {
  const unit = size / DICE;
  const tall = height / 900;
  const gravity = (9.81 / PANE_HEIGHT) * height;
  const halfW = width / 2;
  const halfH = height / 2;

  // The clumps: every piece goes with the nearest of a loose grid of points
  const pitch = CLUMP * size;
  const points = new Map();
  const pointAt = (i, j) => {
    const key = i * 4096 + j;
    if (!points.has(key)) points.set(key, { x: (i + 0.15 + rand() * 0.7) * pitch, y: (j + 0.15 + rand() * 0.7) * pitch, pieces: [] });
    return points.get(key);
  };
  for (const piece of pieces) {
    const i = Math.floor(piece.centre.x / pitch);
    const j = Math.floor(piece.centre.y / pitch);
    let nearest = null;
    let least = Infinity;
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        const point = pointAt(i + di, j + dj);
        const away = (point.x - piece.centre.x) ** 2 + (point.y - piece.centre.y) ** 2;
        if (away < least) {
          least = away;
          nearest = point;
        }
      }
    }
    nearest.pieces.push(piece);
  }

  // The collapse doesn't spread evenly: a number between -1 and 1 that changes slowly across the pane
  const lumps = [0, 1, 2].map(() => {
    const way = rand() * Math.PI * 2;
    const turn = (Math.PI * 2) / ((150 + rand() * 170) * tall);
    return [Math.cos(way) * turn, Math.sin(way) * turn, rand() * Math.PI * 2];
  });
  const uneven = (x, y) => lumps.reduce((sum, [kx, ky, phase]) => sum + Math.sin(x * kx + y * ky + phase), 0) / 3;
  const around = () => {
    // A direction, any
    const z = rand() * 2 - 1;
    const turn = rand() * Math.PI * 2;
    const flat = Math.sqrt(1 - z * z);
    return [Math.cos(turn) * flat, Math.sin(turn) * flat, z];
  };
  // When something is out of sight: below or beside the viewport, or past the camera
  const leaves = (x, y, radius, push, kick, split) => {
    let time = 0;
    for (; time < 3; time += 1 / 60) {
      const free = Math.max(time - split, 0);
      const z = push[2] * time + kick[2] * free;
      if (z > distance * 0.9) break;
      const near = distance / (distance - z);
      const top = y + push[1] * time + kick[1] * free - 0.5 * gravity * time * time + radius;
      if (top * near < -halfH) break;
      if ((Math.abs(x + push[0] * time + kick[0] * free) - radius) * near > halfW) break;
    }
    return time;
  };

  let count = 0;
  let duration = 0;
  const clumps = [];
  const falls = [];
  for (const clump of points.values()) {
    if (!clump.pieces.length) continue;
    let x = 0;
    let y = 0;
    for (const piece of clump.pieces) {
      x += piece.centre.x;
      y += piece.centre.y;
    }
    x /= clump.pieces.length;
    y /= clump.pieces.length;
    let radius = 1;
    for (const piece of clump.pieces) radius = Math.max(radius, Math.hypot(piece.centre.x - x, piece.centre.y - y));

    const dx = x - impact.x;
    const dy = y - impact.y;
    const reach = Math.hypot(dx, dy) || 1;
    // 1 at the blow, gone a hand's width out: how much of it this clump takes
    const near = Math.exp(-reach / (110 * tall));
    // The blow punches out what is right around it, at once
    const hole = (34 + rand() * 26) * unit;
    const punched = reach < hole;

    let letsGo;
    let push;
    let rate;
    let onset;
    if (punched) {
      letsGo = 0.004 + (reach / hole) * 0.03 + rand() * 0.015;
      const speed = (420 + rand() * 820) * tall;
      push = [
        (dx / reach) * speed * 0.5 + (rand() - 0.5) * 160 * tall,
        (dy / reach) * speed * 0.5 + (rand() - 0.2) * 200 * tall,
        (900 + rand() * 1500) * tall,
      ];
      rate = 5 + rand() * 12;
      onset = 0.01;
    } else {
      // The rest stands, then lets go from the hole outwards, sooner above it, where nothing holds the
      // glass up any more, and last along the border, which hangs on in the frame
      const way = Math.min((reach * (1 - 0.24 * (dy / reach))) / far, 1.25) ** 0.85;
      letsGo = CRACK_TIME + HOLD + SPREAD * way + uneven(x, y) * 0.035 + (rand() - 0.5) * 0.014;
      const held = Math.min(halfW - Math.abs(x), halfH - y);
      if (held < 70 * unit && rand() < 0.75) letsGo += (0.05 + rand() * 0.2) * (1 - held / (70 * unit));
      const out = (12 + 150 * near + rand() * 26) * tall;
      push = [
        (dx / reach) * out + (rand() - 0.5) * 30 * tall,
        (dy / reach) * out + (rand() - 0.4) * 24 * tall,
        (18 + rand() * 70 + 520 * near) * tall,
      ];
      // Most clumps tip their top towards the viewer as they drop
      rate = (0.5 + rand() * 2.1) * (rand() < 0.75 ? 1 : -0.6);
      onset = 0.05 + rand() * 0.1;
    }
    const axis = new THREE.Vector3(1, (rand() - 0.5) * 0.7, (rand() - 0.5) * 0.5).normalize();
    // Some clumps hold together all the way down, shedding only their rim
    const tough = !punched && rand() < 0.26;
    clumps.push({ x, y, letsGo, push });
    falls.push({ at: letsGo + leaves(x, y, radius, push, [0, 0, 0], 0), across: x / halfW });

    for (const piece of clump.pieces) {
      if (count === ROOM) break;
      const { centre, corners } = piece;
      const from = Math.hypot(centre.x - x, centre.y - y);
      const rim = from / radius;
      let split;
      if (punched) split = rand() * 0.035;
      else split = (0.03 - Math.log(1 - rand() * 0.999) * 0.14) * (1.55 - rim) + (tough && rim < 0.75 ? 0.6 : 0);
      const way = around();
      const force = (8 + rand() * 38) * tall * (punched ? 5 : 1);
      const shed = ((5 + rand() * 24) * tall) / (from || 1);
      const kick = [way[0] * force + (centre.x - x) * shed, way[1] * force + (centre.y - y) * shed, way[2] * force * 0.7];
      const own = around();
      const spinRate = (2 + rand() ** 2 * 13) * (punched ? 2.5 : 1);
      const tip = 0.008 + rand() * 0.022;
      const tipAround = rand() * Math.PI * 2;
      const shift = (0.2 + rand()) * 0.9 * unit;
      const shiftAround = rand() * Math.PI * 2;

      const at = count * STRIDE;
      for (let i = 0; i < CORNERS; i++) {
        const corner = corners[Math.min(i, corners.length - 1)];
        data[at + i * 2] = corner.x;
        data[at + i * 2 + 1] = corner.y;
      }
      data.set(
        [
          ...[centre.x, centre.y, rand(), rand()],
          ...[x, y, letsGo, split],
          ...[...push, onset],
          ...[axis.x, axis.y, axis.z, rate],
          ...[...kick, spinRate],
          ...[...own, rand()],
          ...[Math.cos(tipAround) * tip, Math.sin(tipAround) * tip, Math.cos(shiftAround) * shift, Math.sin(shiftAround) * shift],
        ],
        at + CORNERS * 2,
      );
      duration = Math.max(duration, letsGo + leaves(centre.x, centre.y, piece.radius, push, kick, split));
      count++;
    }
  }

  // The dust: specks of glass too small to show anything through. Some are thrown from the blow in
  // the first moments; the rest come off the pane where it lets go, and fall with it. One corner of
  // each trails behind the other two by the time the shutter is open, which draws a fast speck as the
  // streak a camera would see.
  let at = 0;
  const speck = (x, y, release, velocity, radius, rate) => {
    const axis = around();
    const turn = rand() * Math.PI * 2;
    for (let j = 0; j < 3; j++) {
      const angle = turn + (j / 3) * Math.PI * 2 + (rand() - 0.5) * 0.9;
      const long = radius * (0.6 + rand() * 0.8);
      dust.position.set([x + Math.cos(angle) * long, y + Math.sin(angle) * long, 0], at * 3);
      dust.aStart.set([x, y, radius, release], at * 4);
      dust.aFly.set([...velocity, j === 2 ? 1 : 0], at * 4);
      dust.aRoll.set([...axis, rate], at * 4);
      at++;
    }
    duration = Math.max(duration, release + leaves(x, y, radius, velocity, [0, 0, 0], 0));
  };
  for (let i = 0; i < BLOWN; i++) {
    const angle = rand() * Math.PI * 2;
    const out = rand() ** 0.6 * 14 * unit;
    const way = angle + (rand() - 0.5) * 0.9;
    const speed = (110 + rand() ** 2 * 1350) * tall;
    const velocity = [Math.cos(way) * speed, Math.sin(way) * speed + rand() * 260 * tall, (150 + rand() * 1500) * tall];
    speck(impact.x + Math.cos(angle) * out, impact.y + Math.sin(angle) * out, 0.004 + rand() * 0.05, velocity, (0.5 + rand() ** 3 * 2.2) * unit, 16 + rand() * 36);
  }
  for (let i = 0; i < SHED; i++) {
    const clump = clumps[Math.floor(rand() * clumps.length)];
    const velocity = [
      clump.push[0] + (rand() - 0.5) * 180 * tall,
      clump.push[1] + (rand() - 0.5) * 180 * tall,
      clump.push[2] + (20 + rand() * 230) * tall,
    ];
    const x = clump.x + (rand() - 0.5) * pitch;
    const y = clump.y + (rand() - 0.5) * pitch;
    speck(Math.min(Math.max(x, -halfW), halfW), Math.min(Math.max(y, -halfH), halfH), clump.letsGo + rand() * 0.12, velocity, (0.45 + rand() ** 3 * 1.8) * unit, 12 + rand() * 30);
  }

  return { count, duration: duration + 0.03, falls };
}

// Turns the numbers of a break on the right into the same break on the left, and back: everything as
// seen in a mirror. A push changes its x; an axis of rotation keeps its x and changes the rest.
function mirror(data, dust, count) {
  const flipped = [];
  for (let corner = 0; corner < CORNERS; corner++) flipped.push(corner * 2);
  for (const [name, ...which] of [
    ['aCentre', 0],
    ['aClump', 0],
    ['aPush', 0],
    ['aTurn', 1, 2],
    ['aKick', 0],
    ['aSpin', 1, 2],
    ['aTilt', 1, 2],
  ]) {
    for (const i of which) flipped.push(FIELDS.indexOf(name) * 4 + i);
  }
  for (let at = 0; at < count * STRIDE; at += STRIDE) for (const i of flipped) data[at + i] *= -1;
  for (let at = 0; at < dust.position.length; at += 3) dust.position[at] *= -1;
  for (let at = 0; at < dust.aStart.length; at += 4) {
    dust.aStart[at] *= -1;
    dust.aFly[at] *= -1;
    dust.aRoll[at + 1] *= -1;
    dust.aRoll[at + 2] *= -1;
  }
}

export default function createTempered(stage) {
  const { view, textures } = stage;

  const time = uniform(0);
  const impact = uniform(new THREE.Vector2());
  const far = uniform(1); // from the blow to the pane's far corner
  const unit = uniform(1); // 1 where a piece is DICE px wide
  const gravity = uniform(1);
  const thick = uniform(1);
  const gap = uniform(1);
  // The picture on the glass
  const pane = texture(textures[0]);
  const paneCrop = uniform(new THREE.Vector2(1, 1));

  const [aCorners0, aCorners1, aCorners2, aCorners3, aCorners4, aCentre, aClump, aPush, aTurn, aKick, aSpin, aTilt] = FIELDS.map(
    (name) => attribute(name, 'vec4'),
  );
  const letsGoAt = aClump.z;
  const leavesAfter = aClump.w;

  // The vertex: which corner, front or back, and which part
  const vertex = attribute('position', 'vec3');
  const level = vertex.y;
  const part = vertex.z;
  const isCentre = vertex.x.lessThan(-0.5);
  const pair = floor(vertex.x.mul(0.5));
  const four = select(
    pair.lessThan(0.5),
    aCorners0,
    select(pair.lessThan(1.5), aCorners1, select(pair.lessThan(2.5), aCorners2, select(pair.lessThan(3.5), aCorners3, aCorners4))),
  );
  const corner = select(vertex.x.sub(pair.mul(2)).greaterThan(0.5), four.zw, four.xy);

  // From the vertex shader to the fragment shader
  const vRest = varyingProperty('vec2', 'vRest'); // the point's place on the unbroken pane
  const vPoint = varyingProperty('vec3', 'vPoint'); // where it is now
  const vFace = varyingProperty('vec3', 'vFace'); // the way the piece's front points now
  const vWay = varyingProperty('float', 'vWay'); // on a face: 1 at the centre, 0 on the outline
  const vShade = varyingProperty('float', 'vShade');
  const vMotion = varyingProperty('vec3', 'vMotion');
  const vStreak = varyingProperty('float', 'vStreak');

  // When the cracks reach a point of the pane
  const cracksAt = (point) => length(point.sub(impact)).div(far).mul(CRACK_TIME);

  // Where a vertex is at a time. Until the cracks reach its piece nothing is added to its place on the
  // pane, so the unbroken pane is exactly the flat picture.
  const rest = vec3(select(isCentre, aCentre.xy, corner), level.mul(thick).negate());
  const centre = vec3(aCentre.xy, thick.mul(-0.5));
  const hub = vec3(aClump.xy, thick.mul(-0.5));
  const body = (now) => {
    const since = max(now.sub(letsGoAt), 0).toVar();
    // With its clump, then on its own
    const held = min(since, leavesAfter).toVar();
    const free = max(since.sub(leavesAfter), 0).toVar();
    // The clump's turn eases in over `onset`
    const onset = aPush.w;
    const eased = exp(held.div(onset).negate()).oneMinus().toVar();
    const clumpAngle = aTurn.w.mul(held.sub(onset.mul(eased))).toVar();
    const ownAngle = aKick.w.mul(free).toVar();
    const cracked = cracksAt(aCentre.xy).toVar();
    const tilt = vec3(aTilt.xy, 0).mul(smoothstep(cracked, cracked.add(0.012), now)).toVar();
    const turn = (v) => spin(spin(v.add(cross(tilt, v)), aTurn.xyz, clumpAngle), aSpin.xyz, ownAngle);

    // The piece's centre goes around the clump's while it's held. When it leaves, it keeps the speed
    // it had there (the clump's push, its swing around the clump's centre and the fall so far) and
    // adds its own kick.
    const arm = centre.sub(hub).toVar();
    const swung = spin(arm, aTurn.xyz, clumpAngle).toVar();
    const swing = cross(aTurn.xyz, swung).mul(aTurn.w.mul(eased));
    const away = aPush.xyz.add(swing).add(aKick.xyz).add(vec3(0, gravity.mul(held).negate(), 0));
    const fall = (seconds) => vec3(0, gravity.mul(seconds).mul(seconds).mul(-0.5), 0);
    const path = swung.sub(arm).add(aPush.xyz.mul(held)).add(fall(held)).add(away.mul(free)).add(fall(free));

    const local = rest.sub(centre).toVar();
    const point = rest.add(turn(local).sub(local)).add(path).toVar();
    return { point, turn };
  };
  // A point's place on screen, and how much nearer than the pane it looks
  const nearness = (point) => view.distance.div(max(view.distance.sub(point.z), view.distance.mul(0.05)));
  const onScreen = (point) => point.xy.mul(nearness(point));
  // The back and the sides are folded away until the piece's clump lets go
  const folded = part.greaterThan(0.5).and(time.lessThan(letsGoAt));

  // A picture's uv for a point of the viewport
  const cover = (point, crop) => point.div(view.size).mul(crop).add(0.5);

  const material = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  material.positionNode = Fn(() => {
    const { point, turn } = body(time);
    vRest.assign(rest.xy);
    vPoint.assign(point);
    vFace.assign(turn(vec3(0, 0, 1)));
    vWay.assign(select(isCentre, 1, 0));
    return select(folded, centre, point);
  })();
  material.colorNode = Fn(() => {
    const isBack = part.greaterThan(0.5).and(part.lessThan(1.5));
    const isSide = part.greaterThan(1.5);
    // 0 → 1 as the cracks run past, and as the piece's clump lets go
    const reach = length(vRest.sub(impact));
    const arrives = cracksAt(vRest);
    const cracked = smoothstep(arrives, arrives.add(0.01), time);
    const loose = smoothstep(letsGoAt, letsGoAt.add(0.05), time);

    // A piece is flat on every side, so the way a side faces is read off the side itself
    const toEye = normalize(cameraPosition.sub(vPoint)).toVar();
    const across = dFdx(vPoint).toVar();
    const down = dFdy(vPoint).toVar();
    const front = normalize(vFace).toVar();
    const normal = select(isSide, normalize(cross(across, down)), front).toVar();
    normal.assign(select(dot(normal, toEye).lessThan(0), normal.negate(), normal));
    const facing = max(dot(normal, toEye), 0);
    const mirrored = reflect(toEye.negate(), normal).toVar();
    const flash = (direction, from) =>
      smoothstep(from, 0.997, dot(direction, constant(KEY)))
        .mul(4)
        .add(smoothstep(from + 0.003, 0.997, dot(direction, constant(WINDOW))).mul(2.5));

    // The picture on the piece. Once cracked, each piece sits a hair off its neighbours, so its bit of
    // the picture shifts and its glass is a shade lighter or darker.
    const shift = aTilt.zw.mul(cracked).mul(select(isBack, 0, 1));
    const picture = pane.sample(cover(vRest.add(shift), paneCrop)).rgb;
    const dim = pane.sample(cover(aCentre.xy, paneCrop)).level(4).rgb;
    const tone = aSpin.w.sub(0.5).mul(0.16).add(1);
    const lamp = max(dot(normal, constant(LAMP)), 0).div(LAMP.z).mul(0.4).add(0.6);
    const tinted = picture
      .mul(mix(vec3(1), vec3(0.955, 1, 0.972).mul(tone).mul(lamp), cracked))
      .mul(select(isBack, 0.8, 1))
      .toVar();
    // The face: the picture through faintly green glass, the room's reflection over it, and a flash
    // when a loose piece mirrors the softbox or the window
    const shine = reflects(0.04, facing).mul(cracked);
    const reflection = room(mirrored).mul(shine);
    const face = tinted
      .mul(shine.oneMinus())
      .add(reflection)
      .add(vec3(0.92, 1, 0.96).mul(flash(mirrored, 0.991).mul(loose).mul(0.3)))
      .toVar();

    // Crushed white at the blow
    const crushed = smoothstep(unit.mul(2), unit.mul(16), reach).oneMinus().mul(cracked);
    const grain = fract(sin(dot(floor(vRest.mul(2.5)), vec2(12.9898, 78.233))).mul(43758.5453));
    face.assign(mix(face, vec3(0.78, 0.86, 0.83).mul(grain.mul(0.9).add(0.35)), crushed.mul(0.7)));

    // How far a point of a face is from the piece's outline, and which way the outline faces there:
    // vWay falls from 1 at the centre to 0 on the outline, evenly across each triangle
    const wayAcross = dFdx(vWay);
    const wayDown = dFdy(vWay);
    const e = dot(across, across);
    const f = dot(across, down);
    const g = dot(down, down);
    const slope = across
      .mul(wayAcross.mul(g).sub(wayDown.mul(f)))
      .add(down.mul(wayDown.mul(e).sub(wayAcross.mul(f))))
      .div(max(e.mul(g).sub(f.mul(f)), 1e-9))
      .toVar();
    const steep = max(length(slope), 1e-5);
    const fromEdge = vWay.div(steep);
    const out = slope.div(steep).negate();
    const soft = max(length(across), length(down)).mul(0.75);
    const lit = max(dot(out, constant(KEY)), 0);

    // The crack along the outline. While the pieces still touch it's a fine line, shown as the cracks
    // run past: light where the break faces the softbox, darker where it faces away, wider and
    // brighter along some stretches than others, with a spark here and there. Once the piece is loose
    // it's the corner of the glass, which lights up where it mirrors a light.
    const seed = aCentre.z;
    const run = vRest.x.mul(0.31).add(vRest.y.mul(0.23)).div(unit).add(seed.mul(57));
    const catches = wander(run).mul(wander(run.mul(0.37).add(seed.mul(131)).add(9)));
    // A hair wide while the pane stands; a loose piece shows the bevel its break left all around it
    const width = mix(unit.mul(mix(0.3, 0.85, wander(run.mul(0.6).add(21)))), aCentre.w.mul(0.7).add(1.3).mul(unit), loose);
    const border = min(view.size.x.mul(0.5).sub(vRest.x.abs()), view.size.y.mul(0.5).sub(vRest.y.abs()));
    const band = smoothstep(width.sub(soft), width.add(soft), fromEdge)
      .oneMinus()
      .mul(cracked)
      .mul(max(smoothstep(unit.mul(1.5), unit.mul(2.5), border), loose));
    const spark = smoothstep(0.93, 0.99, wander(run.mul(2.3).add(seed.mul(311))))
      .mul(lit.mul(0.8).add(0.2))
      .mul(2.2);
    const hairline = face
      .mul(lit.mul(0.3).add(0.62))
      .add(vec3(0.86, 1, 0.94).mul(pow(lit, 1.5).mul(0.55).add(0.05).mul(catches.mul(1.6).add(0.25)).add(spark)));
    const edge = normalize(normal.add(out.mul(1.1))).toVar();
    const glow = max(dot(edge, constant(KEY)), 0);
    const rim = tinted
      .mul(0.5)
      .add(vec3(0.62, 0.86, 0.74).mul(glow.mul(0.75).add(0.2)).mul(catches.mul(0.8).add(0.6)))
      .add(room(reflect(toEye.negate(), edge)).mul(reflects(0.07, max(dot(edge, toEye), 0))).mul(catches.mul(1.1).add(0.3)))
      .add(vec3(0.92, 1, 0.96).mul(flash(reflect(toEye.negate(), edge), 0.975).mul(0.7)));
    face.assign(mix(face, mix(hairline, rim, loose), band));

    // A broken side: pale green and frosted where the break is rough, lit by the softbox, tinted a
    // little by the picture and lighter at its two rims, with patches as smooth as a mirror that lean
    // every way, so the room's lights come and go on it as sparkles.
    const along = normalize(cross(front, normal));
    const lean = wander(run.mul(1.7).add(level.mul(2.3))).sub(0.5).mul(2);
    const roll = wander(run.mul(1.1).add(level.mul(1.5)).add(57)).sub(0.5).mul(2);
    const smoothPatch = smoothstep(0.55, 0.85, wander(run.mul(0.9).add(113)));
    const rough = normalize(normal.add(along.mul(lean.mul(0.5))).add(front.mul(roll.mul(0.4)))).toVar();
    const bounced = reflect(toEye.negate(), rough).toVar();
    const rims = smoothstep(0, 0.42, min(level, level.oneMinus())).oneMinus();
    const frost = mix(dim, vec3(0.6, 0.84, 0.72), 0.62);
    const sideLit = max(dot(rough, constant(KEY)), 0).mul(0.8).add(max(rough.y, 0).mul(0.25)).add(0.22);
    const side = frost
      .mul(sideLit)
      .mul(rims.mul(0.35).add(0.75))
      .mul(mix(1, 0.55, smoothPatch))
      .add(room(bounced).mul(reflects(0.05, max(dot(rough, toEye), 0))).mul(mix(0.12, 1, smoothPatch)))
      .add(vec3(0.92, 1, 0.96).mul(flash(bounced, 0.97).mul(smoothPatch).mul(0.8)));

    return vec4(select(isSide, side, face), 1);
  })();

  // The fronts again, flat and white, drawn into the stage's shadow. Where two overlap, the darker
  // one counts.
  const shadowMaterial = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.MaxEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
  });
  shadowMaterial.positionNode = Fn(() => {
    // Flat on the picture underneath, where the light throws it; fainter the higher the piece is
    const { point } = body(time);
    const lift = max(point.z, 0).add(gap);
    vShade.assign(lift.div(view.size.y.mul(0.28)).add(1).pow(2).reciprocal());
    return vec3(point.xy.add(vec2(SHADOW.x, SHADOW.y).mul(lift)), 0);
  })();
  shadowMaterial.colorNode = vec4(vec3(vShade), 1);

  // And once more for the stage's camera: how each piece moves on screen while the shutter is open,
  // and how near it is
  const motionMaterial = new THREE.NodeMaterial();
  motionMaterial.side = THREE.DoubleSide;
  motionMaterial.blending = THREE.NoBlending;
  motionMaterial.positionNode = Fn(() => {
    const { point } = body(time);
    const before = body(time.sub(SHUTTER));
    vMotion.assign(vec3(onScreen(point).sub(onScreen(before.point)), nearness(point)));
    return select(folded, centre, point);
  })();
  motionMaterial.fragmentNode = vec4(vMotion, 1);

  // The dust: only the light it mirrors is drawn, added to what's behind. A speck glints whenever it
  // turns roughly towards a light.
  const aStart = attribute('aStart', 'vec4'); // where it comes from x, y; its size; when
  const aFly = attribute('aFly', 'vec4'); // its push x, y, z; 1 on the corner that trails
  const aRoll = attribute('aRoll', 'vec4'); // the axis it spins around; how fast
  const speckAt = (now) => {
    const since = max(now.sub(aStart.w), 0).toVar();
    const origin = vec3(aStart.xy, 0);
    const local = vertex.sub(origin).toVar();
    const turn = (v) => spin(v, aRoll.xyz, aRoll.w.mul(since));
    const fall = vec3(0, gravity.mul(since).mul(since).mul(-0.5), 0);
    return { point: vertex.add(turn(local).sub(local)).add(aFly.xyz.mul(since)).add(fall).toVar(), turn, since };
  };
  const dustMaterial = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  dustMaterial.positionNode = Fn(() => {
    // The corner that trails is where the speck was when the shutter opened
    const { point, turn, since } = speckAt(time.sub(aFly.w.mul(SHUTTER)));
    vPoint.assign(point);
    vFace.assign(turn(vec3(0, 0, 1)));
    // A streak is as bright as its speck, spread over its length
    const speed = length(aFly.xy.add(vec2(0, gravity.mul(since).negate()))).mul(nearness(point));
    vStreak.assign(aStart.z.mul(2).div(aStart.z.mul(2).add(speed.mul(SHUTTER))));
    return select(time.lessThan(aStart.w), vec3(aStart.xy, 0), point);
  })();
  dustMaterial.colorNode = Fn(() => {
    const toEye = normalize(cameraPosition.sub(vPoint)).toVar();
    const normal = normalize(vFace).toVar();
    normal.assign(select(dot(normal, toEye).lessThan(0), normal.negate(), normal));
    const mirrored = reflect(toEye.negate(), normal);
    const glint = smoothstep(0.82, 0.98, dot(mirrored, constant(KEY)))
      .mul(2.4)
      .add(smoothstep(0.86, 0.98, dot(mirrored, constant(WINDOW))).mul(1.6));
    const light = room(mirrored)
      .mul(reflects(0.08, max(dot(normal, toEye), 0)))
      .add(vec3(0.92, 1, 0.96).mul(glint));
    return vec4(light.mul(vStreak), 1);
  })();

  // The pieces: one mesh, drawn once per piece with that piece's numbers
  const shared = pieceMesh();
  const data = new Float32Array(ROOM * STRIDE);
  const numbers = new THREE.InstancedInterleavedBuffer(data, STRIDE, 1);
  const pieceGeometry = (only) => {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(shared.index);
    geometry.setAttribute('position', shared.position);
    FIELDS.forEach((name, i) => geometry.setAttribute(name, new THREE.InterleavedBufferAttribute(numbers, 4, i * 4)));
    if (only) geometry.setDrawRange(0, only);
    geometry.instanceCount = 0;
    return geometry;
  };
  const whole = pieceGeometry();
  const fronts = pieceGeometry(shared.fronts);

  const dust = {
    position: new Float32Array((BLOWN + SHED) * 9),
    aStart: new Float32Array((BLOWN + SHED) * 12),
    aFly: new Float32Array((BLOWN + SHED) * 12),
    aRoll: new Float32Array((BLOWN + SHED) * 12),
  };
  const dustGeometry = new THREE.BufferGeometry();
  for (const [name, array] of Object.entries(dust)) {
    dustGeometry.setAttribute(name, new THREE.BufferAttribute(array, name === 'position' ? 3 : 4));
  }

  const mesh = new THREE.Mesh(whole, material);
  const specks = new THREE.Mesh(dustGeometry, dustMaterial);
  const shadowMesh = new THREE.Mesh(fronts, shadowMaterial);
  const motionMesh = new THREE.Mesh(whole, motionMaterial);
  for (const each of [mesh, specks, shadowMesh, motionMesh]) each.frustumCulled = false;
  mesh.visible = false;
  specks.visible = false;
  stage.scene.add(mesh, specks);
  const shadowScene = new THREE.Scene();
  shadowScene.add(shadowMesh);
  const motionScene = new THREE.Scene();
  motionScene.add(motionMesh);

  const drawShadow = () => {
    stage.renderer.setRenderTarget(stage.shadow);
    stage.renderer.render(shadowScene, stage.camera);
  };

  // The next break is worked out ahead, while nothing moves, so a press starts at once: its numbers
  // are already in `data` and `dust`, as a break on the right
  let ahead = null;
  let running = false;
  const fits = () => ahead && ahead.width === view.width && ahead.height === view.height;
  const work = () => {
    const { pieces, rand, ...broken } = shape(view.width, view.height);
    return { ...broken, ...fill(data, dust, { pieces, rand, ...broken }, view.distance.value), side: 1 };
  };
  const later = window.requestIdleCallback ?? ((run) => setTimeout(run, 200));
  let waiting = 0;
  const prepare = () => {
    // Once the viewport has kept its size for a moment
    clearTimeout(waiting);
    waiting = setTimeout(() => {
      later(() => {
        if (!running && !fits()) ahead = work();
      });
    }, 250);
  };

  const sound = createSound({ burst: 'audio/tempered-burst.mp3', clinks: 'audio/glass-on-glass.mp3' });

  // The sound of a break on the side of `direction`: the pane bursting, then the patter of its clumps
  // reaching the floor. One clump in every few is heard, so the patter is as dense as the fall.
  const score = (falls, direction) => {
    sound.hush();
    sound.play('burst', { rate: between(0.96, 1.04), pan: direction * 0.35 });
    const inOrder = [...falls].sort((a, b) => a.at - b.at);
    const every = Math.max(inOrder.length / HEARD, 1);
    for (let i = Math.random() * every; i < inOrder.length; i += every) {
      const fall = inOrder[Math.floor(i)];
      const [from, lasts] = oneOf(CLINKS);
      sound.play('clinks', {
        after: fall.at + FLOOR,
        from,
        lasts,
        gain: between(0.08, 0.18),
        // Small pieces: higher than the recording
        rate: between(1.35, 1.9),
        pan: fall.across * direction * 0.8,
      });
    }
  };

  // Breaks the layer showing picture `from` over picture `to` (indices), hit on the side of
  // `direction` (1: right, -1: left). Returns the break.
  const begin = ({ from, to, direction }) => {
    running = true;
    const broken = fits() ? ahead : work();
    ahead = null;
    if (direction !== broken.side) mirror(data, dust, broken.count);
    numbers.needsUpdate = true;
    whole.instanceCount = broken.count;
    fronts.instanceCount = broken.count;
    for (const name of Object.keys(dust)) dustGeometry.getAttribute(name).needsUpdate = true;

    impact.value.set(broken.impact.x * direction, broken.impact.y);
    far.value = broken.far;
    unit.value = broken.size / DICE;
    gravity.value = (9.81 / PANE_HEIGHT) * view.height;
    thick.value = THICKNESS * view.height;
    gap.value = GAP * view.height;

    pane.value = textures[from];
    stage.crop(paneCrop.value, from);
    stage.show(to);
    stage.under.shade.value = 0.42;
    stage.before = drawShadow;
    stage.moving = motionScene;
    mesh.visible = true;
    specks.visible = true;
    tempered.update(0);
    return broken;
  };

  const tempered = {
    // The picture at rest
    show(index) {
      stage.show(index);
      stage.render();
    },

    resize() {
      stage.resize();
      stage.render();
      prepare();
    },

    // Breaks the layer showing picture `from` over picture `to` (indices), hit on the side of
    // `direction` (1: right, -1: left). Returns how long it takes.
    start(change) {
      const broken = begin(change);
      score(broken.falls, change.direction);
      return broken.duration;
    },

    update(seconds) {
      time.value = seconds;
      stage.render();
    },

    end() {
      running = false;
      mesh.visible = false;
      specks.visible = false;
      stage.under.shade.value = 0;
      stage.before = null;
      stage.moving = null;
      stage.render();
      prepare();
    },
  };

  // One pane drawn and put away while the page loads, so the shaders are ready for the first press
  begin({ from: 0, to: 0, direction: 1 });
  tempered.end();
  return tempered;
}
