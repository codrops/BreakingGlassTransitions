// Laminated glass breaking: the layer over the current picture is a pane of laminated glass, two panes
// with a film of plastic between them. It's hit near the side you're going to. Long cracks run out from
// the blow, cracks that go around it follow, ring after ring, and the pane dents in. Nothing falls: the
// film holds every piece. Then the frame lets go of the pane, at the top corner on that side first, and
// what is now a heavy blanket of glass folds forwards over its bottom edge and drops. The next picture
// lies underneath.
//
// js/web.js works out the pieces, and js/slump.js how the sheet comes down (once per viewport size, ahead
// of time). Here every piece is one instance of the same small mesh, a front and a back with room for the
// most corners a piece can have. A corner is put where the sheet is at its place on the pane, which is
// read from a small texture holding the sheet's points at the current time: neighbouring pieces stay
// joined, and each one is lit as a bit of glass that faces its own way. The cut edge of the glass around
// the pane and the crumbs the break sheds are two more meshes.
//
// Space is the stage's: CSS px from the viewport's centre, y up, z towards the viewer. Times in seconds.

import * as THREE from './three.webgpu.js';
import {
  Fn,
  abs,
  atan,
  attribute,
  cameraPosition,
  cross,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  floor,
  fract,
  ivec2,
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
  sqrt,
  texture,
  uniform,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from './three.tsl.js';
import { seeded } from './random.js';
import { KEY, LAMP, SHADOW, WINDOW, constant, reflects, room, spin, wander } from './room.js';
import { RATE, slumpSheet } from './slump.js';
import { FLOOR, between, createSound, oneOf } from './sound.js';
import { SHUTTER } from './stage.js';
import { CORNERS, webPattern } from './web.js';

// The most pieces a pane is drawn with
const MOST = 6000;
// How long the long cracks take to reach the pane's far corner, how long the rings take to follow them
// there, and when the frame starts to let go
const RADIAL = 0.03;
const RINGS = 0.13;
const RELEASE = 0.15;
// audio/glass-crunch.mp3 is eight crunches end to end, and audio/laminate-cracks.mp3 three sharp cracks
// then five crackles: where each starts and how long it is. And how many crunches a fall is heard with.
const CRUNCHES = [
  [0, 0.73],
  [0.73, 0.362],
  [1.092, 1.135],
  [2.227, 0.268],
  [2.495, 0.372],
  [2.867, 1.119],
  [3.986, 0.92],
  [4.906, 0.504],
];
const TICKS = [
  [0, 0.28],
  [0.28, 0.28],
  [0.56, 0.24],
];
const CRACKLES = [
  [0.8, 0.345],
  [1.145, 0.372],
  [1.517, 0.425],
  [1.942, 0.387],
  [2.329, 0.332],
];
const CRUNCHES_HEARD = 7;
// The height in metres the viewport stands for: with it, the sheet falls as fast as a pane that size
const PANE_HEIGHT = 0.8;
// As shares of the viewport's height: the glass's thickness, the gap between the pane and the picture
// underneath (what its shadow shows), how deep the blow dents the pane and how far the dent reaches
const THICKNESS = 0.0065;
const GAP = 0.008;
const DENT = 0.011;
const DENT_REACH = 0.14;
// How many stretches each side of the pane's rim is drawn with
const RIM = 96;
// The crumbs: specks of glass thrown off by the blow, and specks shed where the sheet folds
const BLOWN = 140;
const SHED = 520;

// What each piece carries, four numbers at a time
const FIELDS = [
  'aCorners0', // its outline, two corners in each: x, y, x, y
  'aCorners1',
  'aCorners2',
  'aCorners3',
  'aCorners4',
  'aCentre', // its centre x, y; a random number; how light or dark its glass is (0 to 1)
  'aTilt', // how far it tips out of the sheet, two ways; how far its picture shifts x, y
];
const STRIDE = FIELDS.length * 4;

// Where the shadow on the sheet itself is read around each pixel, in CSS px
const SELF_TAPS = [[0, 0]];
for (let i = 0; i < 6; i++) SELF_TAPS.push([Math.cos(i * 1.0472 + 0.3) * 13, Math.sin(i * 1.0472 + 0.3) * 13]);

// The mesh every piece is drawn with. A vertex says which corner of the outline it sits on (-1: the
// centre) and whether on the front (0) or the back (1). The fronts come first, so the shadow can draw
// them alone.
function pieceMesh() {
  const position = [];
  const add = (corner, level) => position.push(corner, level, 0) / 3 - 1;
  const each = (make) => Array.from({ length: CORNERS }, (_, corner) => make(corner));
  const frontCentre = add(-1, 0);
  const front = each((corner) => add(corner, 0));
  const backCentre = add(-1, 1);
  const back = each((corner) => add(corner, 1));
  const index = [];
  const next = (corner) => (corner + 1) % CORNERS;
  each((corner) => index.push(frontCentre, front[corner], front[next(corner)]));
  const fronts = index.length;
  each((corner) => index.push(backCentre, back[next(corner)], back[corner]));
  return {
    position: new THREE.BufferAttribute(new Float32Array(position), 3),
    index: new THREE.BufferAttribute(new Uint16Array(index), 1),
    fronts,
  };
}

// The pane's rim, the cut edge of the glass all around it: a band from the front to the back. A vertex
// says where on the border it is (x, y, as shares of the pane's size) and whether on the front (0) or
// the back (1).
function rimMesh() {
  const corners = [
    [-0.5, 0.5],
    [0.5, 0.5],
    [0.5, -0.5],
    [-0.5, -0.5],
  ];
  const position = [];
  const index = [];
  const total = RIM * 4;
  for (let n = 0; n < total; n++) {
    const from = corners[Math.floor(n / RIM)];
    const to = corners[(Math.floor(n / RIM) + 1) % 4];
    const along = (n % RIM) / RIM;
    const x = from[0] + (to[0] - from[0]) * along;
    const y = from[1] + (to[1] - from[1]) * along;
    position.push(x, y, 0, x, y, 1);
    const here = n * 2;
    const there = ((n + 1) % total) * 2;
    index.push(here, here + 1, there + 1, here, there + 1, there);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(position), 3));
  geometry.setIndex(index);
  return geometry;
}

// The pane's break for a viewport: where it's hit, on the side of `direction`, and the pieces
function shape(width, height, direction) {
  const rand = seeded(Math.floor(Math.random() * 2 ** 32));
  const unit = Math.max(Math.min(Math.max(height / 900, 0.8), 1.4), Math.sqrt((width * height) / 5.5e6));
  const impact = { x: direction * width * (0.3 + rand() * 0.12), y: (rand() - 0.5) * height * 0.56 };
  return { unit, impact, rand, ...webPattern({ width, height, impact, unit, rand }) };
}

// Fills in the pieces' numbers. Returns how many pieces there are.
function fill(data, { pieces, impact, unit, rand }) {
  let count = 0;
  for (const { corners, centre } of pieces) {
    if (count === MOST) break;
    const at = count * STRIDE;
    for (let i = 0; i < CORNERS; i++) {
      const corner = corners[Math.min(i, corners.length - 1)];
      data[at + i * 2] = corner.x;
      data[at + i * 2 + 1] = corner.y;
    }
    // The pieces around the blow are knocked about the most
    const near = Math.exp(-Math.hypot(centre.x - impact.x, centre.y - impact.y) / (120 * unit));
    const tip = 0.006 + rand() * 0.016 + near * rand() * 0.05;
    const tipAround = rand() * Math.PI * 2;
    const shift = (0.2 + rand()) * (0.8 + near * 1.6) * unit;
    const shiftAround = rand() * Math.PI * 2;
    data.set(
      [
        ...[centre.x, centre.y, rand(), rand()],
        ...[Math.cos(tipAround) * tip, Math.sin(tipAround) * tip, Math.cos(shiftAround) * shift, Math.sin(shiftAround) * shift],
      ],
      at + CORNERS * 2,
    );
    count++;
  }
  return count;
}

// Fills in the crumbs' numbers: specks too small to show anything through. Some are thrown from the blow
// in the first moments; the rest come off the sheet where and when it bends sharply, with the speed the
// sheet has there, and fall. One corner of each trails behind the other two by the time the shutter is
// open, which draws a fast speck as the streak a camera would see.
function crumble(dust, { impact, unit, rand }, sheet, direction, distance) {
  const { across, up, frames, width, height } = sheet;
  const tall = height / 900;
  const gravity = (9.81 / PANE_HEIGHT) * height;
  // Whether a speck is out of sight when the sheet is
  const gone = (from, release, velocity) => {
    const since = RELEASE + sheet.duration - release;
    const near = distance / (distance - Math.min(from[2] + velocity[2] * since, distance * 0.9));
    const y = from[1] + velocity[1] * since - 0.5 * gravity * since * since;
    return (y + 4 * unit) * near < -height / 2 || Math.abs(from[0] + velocity[0] * since) * near > width / 2 + 4 * unit;
  };
  const around = () => {
    // A direction, any
    const z = rand() * 2 - 1;
    const turn = rand() * Math.PI * 2;
    const flat = Math.sqrt(1 - z * z);
    return [Math.cos(turn) * flat, Math.sin(turn) * flat, z];
  };
  let at = 0;
  const speck = (from, release, velocity, radius, rate) => {
    const axis = around();
    const turn = rand() * Math.PI * 2;
    for (let j = 0; j < 3; j++) {
      const angle = turn + (j / 3) * Math.PI * 2 + (rand() - 0.5) * 0.9;
      const long = radius * (0.6 + rand() * 0.8);
      dust.position.set([Math.cos(angle) * long, Math.sin(angle) * long, radius], at * 3);
      dust.aStart.set([...from, release], at * 4);
      dust.aFly.set([...velocity, j === 2 ? 1 : 0], at * 4);
      dust.aRoll.set([...axis, rate], at * 4);
      at++;
    }
  };
  for (let i = 0; i < BLOWN; i++) {
    const angle = rand() * Math.PI * 2;
    const out = rand() ** 0.6 * 12 * unit;
    const way = angle + (rand() - 0.5) * 0.9;
    const speed = (60 + rand() ** 2 * 800) * tall;
    const velocity = [Math.cos(way) * speed, Math.sin(way) * speed + rand() * 160 * tall, (120 + rand() * 1100) * tall];
    speck([impact.x + Math.cos(angle) * out, impact.y + Math.sin(angle) * out, 0], 0.004 + rand() * 0.05, velocity, (0.45 + rand() ** 3 * 1.7) * unit, 16 + rand() * 36);
  }
  const last = frames.length - 1;
  let shed = 0;
  for (let tries = 0; last > 8 && shed < SHED && tries < SHED * 40; tries++) {
    const frame = 2 + Math.floor(rand() * (last * 0.72 - 2));
    const i = Math.floor(rand() * across);
    const j = 1 + Math.floor(rand() * (up - 2));
    const point = (f, row) => frames[f].subarray((row * across + i) * 3, (row * across + i) * 3 + 3);
    const [below, here, above] = [point(frame, j - 1), point(frame, j), point(frame, j + 1)];
    // How sharply the sheet turns here, from the point below to the point above
    const a = [here[1] - below[1], here[2] - below[2]];
    const b = [above[1] - here[1], above[2] - here[2]];
    const turn = Math.abs(Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1]));
    if (turn < 0.1 + rand() * 0.3) continue;
    const [earlier, later] = [point(frame - 1, j), point(frame + 1, j)];
    const kick = around();
    const force = (30 + rand() * 150) * tall;
    const velocity = [0, 1, 2].map((c) => ((later[c] - earlier[c]) * RATE) / 2 + kick[c] * force);
    velocity[0] *= direction;
    const from = [(here[0] + (rand() - 0.5) * (frames[0][3] - frames[0][0])) * direction, here[1], here[2]];
    const release = RELEASE + (frame + rand()) / RATE;
    if (!gone(from, release, velocity)) continue;
    speck(from, release, velocity, (0.55 + rand() ** 3 * 2.3) * unit, 12 + rand() * 30);
    shed++;
  }
  // The specks left over never show
  for (; at < (BLOWN + SHED) * 3; at++) dust.aStart.set([0, 0, 0, 1e9], at * 4);
}

// For the sound: how fast a sheet's bends are changing, 20 times a second of its fall, as [seconds since
// the frame started to let go, how fast from 0 to 1 at the fastest]. A bend is the angle between one
// stretch of the sheet and the next one up.
function bending({ across, up, frames }) {
  const STEP = RATE / 20;
  const bent = (frame) => {
    let sum = 0;
    for (let j = 1; j < up - 1; j++) {
      for (let i = 0; i < across; i += 2) {
        const [below, here, above] = [j - 1, j, j + 1].map((row) => (row * across + i) * 3);
        const a = [0, 1, 2].map((c) => frame[here + c] - frame[below + c]);
        const b = [0, 1, 2].map((c) => frame[above + c] - frame[here + c]);
        const along = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b) || 1);
        sum += Math.acos(Math.min(Math.max(along, -1), 1));
      }
    }
    return sum;
  };
  const bends = [];
  let before = 0;
  for (let f = STEP; f < frames.length; f += STEP) {
    const now = bent(frames[f]);
    bends.push([(f - STEP / 2) / RATE, Math.abs(now - before)]);
    before = now;
  }
  const most = Math.max(...bends.map(([, much]) => much), 1e-9);
  return bends.map(([at, much]) => [at, much / most]);
}

// A sheet that never comes down: four points
const still = (width, height) => ({
  width,
  height,
  across: 2,
  up: 2,
  frames: [new Float32Array([-width / 2, -height / 2, 0, width / 2, -height / 2, 0, -width / 2, height / 2, 0, width / 2, height / 2, 0])],
  duration: 0,
});

// Where a sheet's points are at a time, as how far each is from its place on the pane (x, y, z)
function pose({ frames }, seconds, into) {
  const last = frames.length - 1;
  const at = Math.min(Math.max(seconds * RATE, 0), last);
  const first = Math.floor(at);
  const share = at - first;
  const a = frames[first];
  const b = frames[Math.min(first + 1, last)];
  const rest = frames[0];
  for (let from = 0, to = 0; from < rest.length; from += 3, to += 4) {
    into[to] = a[from] + (b[from] - a[from]) * share - rest[from];
    into[to + 1] = a[from + 1] + (b[from + 1] - a[from + 1]) * share - rest[from + 1];
    into[to + 2] = a[from + 2] + (b[from + 2] - a[from + 2]) * share - rest[from + 2];
  }
}

// The way a posed sheet faces at each of its points (x, y, z), and how tightly it's bent there: 1 over
// the radius of the bend, as a share of the pane's height
function face({ across, up, frames, height }, posed, into) {
  const rest = frames[0];
  const point = (i, j, c) => rest[(j * across + i) * 3 + c] + posed[(j * across + i) * 4 + c];
  for (let j = 0; j < up; j++) {
    for (let i = 0; i < across; i++) {
      const left = Math.max(i - 1, 0);
      const right = Math.min(i + 1, across - 1);
      const below = Math.max(j - 1, 0);
      const above = Math.min(j + 1, up - 1);
      const ux = point(right, j, 0) - point(left, j, 0);
      const uy = point(right, j, 1) - point(left, j, 1);
      const uz = point(right, j, 2) - point(left, j, 2);
      const vx = point(i, above, 0) - point(i, below, 0);
      const vy = point(i, above, 1) - point(i, below, 1);
      const vz = point(i, above, 2) - point(i, below, 2);
      const x = uy * vz - uz * vy;
      const y = uz * vx - ux * vz;
      const z = ux * vy - uy * vx;
      const size = Math.hypot(x, y, z) || 1;
      into.set([x / size, y / size, z / size, 0], (j * across + i) * 4);
    }
  }
  const way = (i, j, c) => into[(j * across + i) * 4 + c];
  for (let j = 0; j < up; j++) {
    for (let i = 0; i < across; i++) {
      let bend = 0;
      for (const [i2, j2] of [
        [Math.min(i + 1, across - 1), j],
        [i, Math.min(j + 1, up - 1)],
        [Math.max(i - 1, 0), j],
        [i, Math.max(j - 1, 0)],
      ]) {
        if (i2 === i && j2 === j) continue;
        const turn = Math.hypot(way(i2, j2, 0) - way(i, j, 0), way(i2, j2, 1) - way(i, j, 1), way(i2, j2, 2) - way(i, j, 2));
        const apart = Math.hypot(point(i2, j2, 0) - point(i, j, 0), point(i2, j2, 1) - point(i, j, 1), point(i2, j2, 2) - point(i, j, 2));
        bend = Math.max(bend, turn / (apart || 1));
      }
      into[(j * across + i) * 4 + 3] = bend * height;
    }
  }
}

export default function createLaminated(stage) {
  const { view, textures } = stage;

  const time = uniform(0);
  const impact = uniform(new THREE.Vector2());
  const far = uniform(1); // from the blow to the pane's far corner
  const unit = uniform(1); // 1 on a viewport 900px tall
  const thick = uniform(1);
  const gap = uniform(1);
  const gravity = uniform(1);
  const dentDeep = uniform(1);
  const dentReach = uniform(1);
  // 1 when the blow is on the right and the frame lets go there first, -1 for the left
  const side = uniform(1);
  // The picture on the glass
  const pane = texture(textures[0]);
  const paneCrop = uniform(new THREE.Vector2(1, 1));
  // The sheet: its points now and when the shutter opened, and the way it faces, as textures one point
  // per texel, left to right and bottom to top. `grid` is how many squares there are each way.
  const blank = () => new THREE.DataTexture(new Float32Array(16), 2, 2, THREE.RGBAFormat, THREE.FloatType);
  const nowMap = texture(blank());
  const beforeMap = texture(blank());
  const faceMap = texture(blank());
  const grid = uniform(new THREE.Vector2(1, 1));
  const shadowMap = texture(stage.shadow.texture);

  const [aCorners0, aCorners1, aCorners2, aCorners3, aCorners4, aCentre, aTilt] = FIELDS.map((name) => attribute(name, 'vec4'));

  // The vertex: which corner, and front or back
  const vertex = attribute('position', 'vec3');
  const level = vertex.y;
  const isCentre = vertex.x.lessThan(-0.5);
  const pair = floor(vertex.x.mul(0.5));
  const four = select(
    pair.lessThan(0.5),
    aCorners0,
    select(pair.lessThan(1.5), aCorners1, select(pair.lessThan(2.5), aCorners2, select(pair.lessThan(3.5), aCorners3, aCorners4))),
  );
  const corner = select(vertex.x.sub(pair.mul(2)).greaterThan(0.5), four.zw, four.xy);
  // Its place on the unbroken pane
  const place = select(isCentre, aCentre.xy, corner);

  // From the vertex shader to the fragment shader
  const vRest = varyingProperty('vec2', 'vRest'); // the point's place on the unbroken pane
  const vPoint = varyingProperty('vec3', 'vPoint'); // where it is now
  const vFace = varyingProperty('vec3', 'vFace'); // the way the piece's front faces now
  const vLean = varyingProperty('vec3', 'vLean'); // the way the sheet faces at this point
  const vWay = varyingProperty('float', 'vWay'); // 1 at the piece's centre, 0 on its outline
  const vBend = varyingProperty('float', 'vBend'); // how tightly the sheet is bent here
  const vLift = varyingProperty('float', 'vLift'); // how far the point is from its place
  const vLevel = varyingProperty('float', 'vLevel'); // on the rim: 0 at the front, 1 at the back
  const vShade = varyingProperty('vec2', 'vShade');
  const vMotion = varyingProperty('vec3', 'vMotion');
  const vStreak = varyingProperty('float', 'vStreak');

  // When the rings reach a distance from the blow, and when a piece is cracked all around
  const ringsAt = (reach) => pow(reach.div(far), 0.8).mul(RINGS).add(RADIAL * 0.4);
  const brokenAt = ringsAt(length(aCentre.xy.sub(impact))).add(aCentre.z.mul(0.012)).add(0.025);

  // What a map of the sheet holds at a place on the pane, between the four points around it
  const read = (map, at) => {
    const cell = vec2(at.x.mul(side), at.y).div(view.size).add(0.5).mul(grid).toVar();
    const low = floor(cell).clamp(vec2(0), grid.sub(1)).toVar();
    const share = cell.sub(low).clamp(0, 1).toVar();
    const texel = ivec2(low).toVar();
    const lower = mix(map.load(texel), map.load(texel.add(ivec2(1, 0))), share.x);
    const upper = mix(map.load(texel.add(ivec2(0, 1))), map.load(texel.add(ivec2(1, 1))), share.x);
    return mix(lower, upper, share.y);
  };
  // What is true on a sheet that lets go on the right, for the side it lets go on now
  const turned = (v) => vec3(v.x.mul(side), v.y, v.z);

  // The dent: how hard the pane is pressed in at a time (it springs back as the frame lets go), and how
  // much of that a place on the pane gets
  const core = unit.mul(14);
  const pressed = (now) =>
    exp(max(now, 0).div(-0.03))
      .oneMinus()
      .mul(smoothstep(RELEASE, RELEASE + 0.14, now).oneMinus());
  const fromBlow = (at) => sqrt(dot(at.sub(impact), at.sub(impact)).add(core.mul(core)));
  const hollow = (at) => exp(fromBlow(at).div(dentReach).negate());
  const dentAt = (at, now) => hollow(at).mul(pressed(now)).mul(dentDeep).negate();
  // The way the dent makes the pane lean there: towards the blow
  const dentLean = (at, now) => impact.sub(at).div(fromBlow(at)).mul(hollow(at)).mul(pressed(now)).mul(dentDeep.div(dentReach));

  // Where a place on the pane is at a time, on the front or the back. Until the frame lets go and
  // outside the dent nothing is added to it, so the unbroken pane is exactly the flat picture.
  const sheetAt = (map, at, now, depth) =>
    vec3(at, 0)
      .add(turned(read(map, at).xyz))
      .add(vec3(0, 0, dentAt(at, now)))
      .sub(turned(read(faceMap, at).xyz).mul(thick.mul(depth)));
  // A point's place on screen, and how much nearer than the pane it looks
  const nearness = (point) => view.distance.div(max(view.distance.sub(point.z), view.distance.mul(0.05)));
  const onScreen = (point) => point.xy.mul(nearness(point));
  // The backs are folded away until the frame lets go
  const folded = level.greaterThan(0.5).and(time.lessThan(RELEASE));

  // A picture's uv for a point of the viewport
  const cover = (point, crop) => point.div(view.size).mul(crop).add(0.5);
  const flash = (direction, from) =>
    smoothstep(from, 0.997, dot(direction, constant(KEY)))
      .mul(4)
      .add(smoothstep(from + 0.003, 0.997, dot(direction, constant(WINDOW))).mul(2.5));

  const material = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  material.positionNode = Fn(() => {
    const moved = read(nowMap, place).toVar();
    const here = read(faceMap, place).toVar();
    const point = vec3(place, 0)
      .add(turned(moved.xyz))
      .add(vec3(0, 0, dentAt(place, time)))
      .sub(turned(here.xyz).mul(thick.mul(level)))
      .toVar();
    // The way the piece faces: the way the sheet does at its centre, tipped a little its own way once
    // it's cracked all around, and more where the sheet is bent
    const middle = read(faceMap, aCentre.xy).toVar();
    const flat = normalize(turned(middle.xyz).add(vec3(dentLean(aCentre.xy, time), 0))).toVar();
    const tip = smoothstep(brokenAt, brokenAt.add(0.012), time).mul(min(middle.w.mul(0.05), 0.6).add(1));
    const along = normalize(vec3(1, 0, 1e-4).sub(flat.mul(flat.x))).toVar();
    const across = cross(flat, along);
    vFace.assign(normalize(flat.add(along.mul(aTilt.x.mul(tip))).add(across.mul(aTilt.y.mul(tip)))));
    vLean.assign(normalize(turned(here.xyz).add(vec3(dentLean(place, time), 0))));
    vRest.assign(place);
    vPoint.assign(point);
    vWay.assign(select(isCentre, 1, 0));
    vBend.assign(here.w);
    vLift.assign(length(moved.xyz));
    return select(folded, vec3(aCentre.xy, 0), point);
  })();
  material.colorNode = Fn(() => {
    const isBack = level.greaterThan(0.5);
    // 0 → 1 as the piece is cracked all around, and as the sheet comes off the wall here
    const reach = length(vRest.sub(impact));
    const cracked = smoothstep(brokenAt, brokenAt.add(0.012), time);
    const loose = smoothstep(unit.mul(1.5), unit.mul(14), vLift);

    // Where the sheet bends a piece cracks on into smaller ones, so its face follows the sheet most of
    // the way: what the glass mirrors runs on across a piece and jumps a little at the cracks
    const toEye = normalize(cameraPosition.sub(vPoint)).toVar();
    const normal = normalize(normalize(vFace).add(normalize(vLean).mul(4))).toVar();
    normal.assign(select(dot(normal, toEye).lessThan(0), normal.negate(), normal));
    const facing = max(dot(normal, toEye), 0).toVar();
    const mirrored = reflect(toEye.negate(), normal).toVar();

    // The shadow that the part of the sheet already hanging forwards throws on the part still on the
    // wall
    const onWall = vPoint.xy.add(vec2(SHADOW.x, SHADOW.y).mul(vPoint.z));
    const shaded = float(0).toVar();
    for (const [x, y] of SELF_TAPS) shaded.addAssign(shadowMap.sample(stage.drawn(onWall.add(vec2(x, y)).div(view.size).add(0.5))).g);
    const inShadow = shaded
      .div(SELF_TAPS.length)
      .mul(0.55)
      .mul(smoothstep(view.size.y.mul(0.02), view.size.y.mul(0.07), vPoint.z).oneMinus());

    // The picture on the piece. Once cracked, each piece sits a hair off its neighbours, so its bit of
    // the picture shifts and its glass is a shade lighter or darker.
    const shift = aTilt.zw.mul(cracked).mul(select(isBack, 0, 1));
    const picture = pane.sample(cover(vRest.add(shift), paneCrop)).rgb;
    const tone = aCentre.w.sub(0.5).mul(0.14).add(1);
    const lamp = max(dot(normal, constant(LAMP)), 0).div(LAMP.z).mul(0.4).add(0.6);
    const tinted = picture
      .mul(mix(vec3(1), vec3(0.955, 1, 0.972).mul(tone).mul(lamp), cracked))
      .mul(select(isBack, 0.8, 1))
      .mul(inShadow.oneMinus())
      .toVar();
    // The face: the picture through faintly green glass, the room's reflection over it, and a flash
    // when a piece of the hanging sheet mirrors the softbox or the window
    const shine = min(reflects(0.06, facing), 0.38).mul(cracked);
    const face = tinted
      .mul(shine.oneMinus())
      .add(room(mirrored).mul(shine))
      .add(vec3(0.92, 1, 0.96).mul(flash(mirrored, 0.991).mul(loose).mul(0.3)))
      .toVar();

    // Crushed white at the blow, in a ragged star
    const away = vRest.sub(impact);
    const ragged = wander(atan(away.y, away.x).mul(4.1).add(aCentre.z.mul(9))).mul(0.9).add(0.55);
    const crushed = smoothstep(unit.mul(2.5), unit.mul(19), reach.mul(ragged)).oneMinus().mul(smoothstep(0, 0.012, time));
    const grain = fract(sin(dot(floor(vRest.mul(2.5)), vec2(12.9898, 78.233))).mul(43758.5453));
    face.assign(mix(face, vec3(0.78, 0.86, 0.83).mul(grain.mul(0.9).add(0.35)).mul(lamp), crushed.mul(0.75)));

    // How far a point of a piece is from its outline, on the pane, and which way the outline faces
    // there: vWay falls from 1 at the centre to 0 on the outline, evenly across each triangle
    const across = dFdx(vRest).toVar();
    const down = dFdy(vRest).toVar();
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
    const out = slope.div(steep).negate().toVar();
    const soft = max(length(across), length(down)).mul(0.75);
    // The same way in the room, on the sheet as it lies now
    const span = across.x.mul(down.y).sub(across.y.mul(down.x));
    const spanned = select(abs(span).lessThan(1e-9), 1e-9, span);
    const outward = normalize(
      dFdx(vPoint)
        .mul(out.x.mul(down.y).sub(out.y.mul(down.x)).div(spanned))
        .add(dFdy(vPoint).mul(across.x.mul(out.y).sub(across.y.mul(out.x)).div(spanned)))
        .add(vec3(0, 0, 1e-6)),
    ).toVar();
    const lit = max(dot(outward, constant(KEY)), 0);

    // The crack along the outline. A stretch that runs out from the blow shows as the long cracks pass,
    // one that runs around it when its ring comes. It's a fine line: light where the break faces the
    // softbox, darker where it faces away, wider and brighter along some stretches than others, with a
    // spark here and there. Where the sheet bends the cracks open, and seen from the side they show
    // the broken glass inside them.
    const ring = smoothstep(0.45, 0.62, abs(dot(out, away.div(max(reach, 1e-3)))));
    const uneven = wander(vRest.x.mul(0.013).add(vRest.y.mul(0.009)).div(unit).add(4.2));
    const shows = mix(reach.div(far).mul(RADIAL), ringsAt(reach).add(uneven.mul(0.025)), ring);
    const split = smoothstep(shows, shows.add(0.008), time);
    const seed = aCentre.z;
    // Two numbers that change along a crack whichever way it runs
    const run = vRest.x.mul(0.31).add(vRest.y.mul(0.23)).div(unit).add(seed.mul(57));
    const other = vRest.y.mul(0.29).sub(vRest.x.mul(0.19)).div(unit).add(seed.mul(131));
    const catches = wander(run.mul(0.7)).mul(wander(other.mul(0.7).add(9)));
    const hair = unit.mul(mix(0.2, 0.75, wander(run.mul(0.6).add(21)).mul(wander(other.mul(0.45).add(3)).mul(0.7).add(0.3))));
    const slant = sqrt(max(facing.mul(facing).oneMinus(), 0)).div(max(facing, 0.3));
    const gape = min(thick.mul(slant.mul(0.12).add(vBend.mul(0.012))), unit.mul(2.2)).mul(cracked);
    const width = hair.add(gape);
    const border = min(view.size.x.mul(0.5).sub(vRest.x.abs()), view.size.y.mul(0.5).sub(vRest.y.abs()));
    const band = smoothstep(width.sub(soft), width.add(soft), fromEdge)
      .oneMinus()
      .mul(split)
      .mul(smoothstep(unit.mul(1.5), unit.mul(2.5), border));
    const spark = smoothstep(0.93, 0.99, wander(run.mul(2.3).add(seed.mul(311))))
      .mul(smoothstep(0.6, 0.9, wander(other.mul(2.3).add(17))))
      .mul(lit.mul(0.8).add(0.2))
      .mul(2.2);
    const hairline = face
      .mul(lit.mul(0.3).add(0.62))
      .add(vec3(0.86, 1, 0.94).mul(pow(lit, 1.5).mul(0.5).add(0.04).mul(catches.mul(2.2).add(0.06)).add(spark)));
    const edge = normalize(normal.add(outward.mul(1.1))).toVar();
    const glow = max(dot(edge, constant(KEY)), 0);
    const broken = tinted
      .mul(0.5)
      .add(vec3(0.62, 0.86, 0.74).mul(glow.mul(0.75).add(0.1)).mul(catches.mul(1.6).add(0.15)))
      .add(room(reflect(toEye.negate(), edge)).mul(reflects(0.07, max(dot(edge, toEye), 0))).mul(catches.mul(1.1).add(0.3)))
      .add(vec3(0.92, 1, 0.96).mul(flash(reflect(toEye.negate(), edge), 0.975).mul(0.7)));
    face.assign(mix(face, mix(hairline, broken, smoothstep(0, unit.mul(1.2), gape)), band));

    return vec4(face, 1);
  })();

  // The rim: pale green glass, frosted where it was cut, lighter at its two corners, with the dark
  // line of the film down its middle
  const rimMaterial = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  rimMaterial.positionNode = Fn(() => {
    const at = vertex.xy.mul(view.size).toVar();
    const point = sheetAt(nowMap, at, time, vertex.z).toVar();
    vRest.assign(at);
    vPoint.assign(point);
    vLevel.assign(vertex.z);
    // No wider than a line until the frame lets go
    return select(time.lessThan(RELEASE), vec3(at, 0), point);
  })();
  rimMaterial.colorNode = Fn(() => {
    const toEye = normalize(cameraPosition.sub(vPoint)).toVar();
    const normal = normalize(cross(dFdx(vPoint), dFdy(vPoint)).add(vec3(0, 0, 1e-6))).toVar();
    normal.assign(select(dot(normal, toEye).lessThan(0), normal.negate(), normal));
    const frost = mix(pane.sample(cover(vRest, paneCrop)).level(4).rgb, vec3(0.6, 0.84, 0.72), 0.62);
    const run = vRest.x.add(vRest.y).mul(0.21).div(unit);
    const corners = smoothstep(0, 0.42, min(vLevel, vLevel.oneMinus())).oneMinus();
    const film = smoothstep(0.03, 0.09, abs(vLevel.sub(0.5)));
    const sideLit = max(dot(normal, constant(KEY)), 0).mul(0.8).add(max(normal.y, 0).mul(0.25)).add(0.22);
    const colour = frost
      .mul(sideLit)
      .mul(corners.mul(0.35).add(0.75))
      .mul(wander(run).mul(0.3).add(0.8))
      .mul(mix(0.5, 1, film))
      .add(room(reflect(toEye.negate(), normal)).mul(reflects(0.05, max(dot(normal, toEye), 0))).mul(0.35));
    return vec4(colour, 1);
  })();

  // The fronts again, flat, drawn into the stage's shadow. Where two overlap, the darker one counts.
  // Red is the shadow on the picture underneath, fainter the higher the piece is; green is the shadow
  // on the sheet itself, which only the part hanging well forwards throws.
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
    const point = sheetAt(nowMap, place, time, 0).toVar();
    const lift = max(point.z, 0).add(gap);
    const faint = lift.div(view.size.y.mul(0.28)).add(1).pow(2).reciprocal();
    const onSheet = lift.div(view.size.y.mul(0.6)).add(1).reciprocal();
    vShade.assign(vec2(faint, onSheet.mul(smoothstep(view.size.y.mul(0.03), view.size.y.mul(0.09), point.z))));
    return vec3(point.xy.add(vec2(SHADOW.x, SHADOW.y).mul(lift)), 0);
  })();
  shadowMaterial.colorNode = vec4(vShade, 0, 1);

  // And once more for the stage's camera: how each piece moves on screen while the shutter is open,
  // and how near it is
  const motionMaterial = new THREE.NodeMaterial();
  motionMaterial.side = THREE.DoubleSide;
  motionMaterial.blending = THREE.NoBlending;
  motionMaterial.positionNode = Fn(() => {
    const point = sheetAt(nowMap, place, time, level).toVar();
    const before = sheetAt(beforeMap, place, time.sub(SHUTTER), level).toVar();
    vMotion.assign(vec3(onScreen(point).sub(onScreen(before)), nearness(point)));
    return select(folded, vec3(aCentre.xy, 0), point);
  })();
  motionMaterial.fragmentNode = vec4(vMotion, 1);

  // The crumbs: only the light they mirror is drawn, added to what's behind. A speck glints whenever
  // it turns roughly towards a light.
  const aStart = attribute('aStart', 'vec4'); // where it comes from x, y, z; when
  const aFly = attribute('aFly', 'vec4'); // its push x, y, z; 1 on the corner that trails
  const aRoll = attribute('aRoll', 'vec4'); // the axis it spins around; how fast
  const dustMaterial = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  dustMaterial.positionNode = Fn(() => {
    // A vertex holds its place around the speck's centre (x, y) and the speck's size. The corner that
    // trails is where the speck was when the shutter opened.
    const since = max(time.sub(aFly.w.mul(SHUTTER)).sub(aStart.w), 0).toVar();
    const turn = (v) => spin(v, aRoll.xyz, aRoll.w.mul(since));
    const fall = vec3(0, gravity.mul(since).mul(since).mul(-0.5), 0);
    const point = aStart.xyz.add(turn(vec3(vertex.xy, 0))).add(aFly.xyz.mul(since)).add(fall).toVar();
    vPoint.assign(point);
    vFace.assign(turn(vec3(0, 0, 1)));
    // A streak is as bright as its speck, spread over its length
    const speed = length(aFly.xy.add(vec2(0, gravity.mul(since).negate()))).mul(nearness(point));
    vStreak.assign(vertex.z.mul(2).div(vertex.z.mul(2).add(speed.mul(SHUTTER))));
    return select(time.lessThan(aStart.w), aStart.xyz, point);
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
  const data = new Float32Array(MOST * STRIDE);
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
  const rim = new THREE.Mesh(rimMesh(), rimMaterial);
  const specks = new THREE.Mesh(dustGeometry, dustMaterial);
  const shadowMesh = new THREE.Mesh(fronts, shadowMaterial);
  const motionMesh = new THREE.Mesh(whole, motionMaterial);
  const layers = [mesh, rim, specks];
  for (const each of [...layers, shadowMesh, motionMesh]) each.frustumCulled = false;
  for (const each of layers) each.visible = false;
  stage.scene.add(...layers);
  const shadowScene = new THREE.Scene();
  shadowScene.add(shadowMesh);
  const motionScene = new THREE.Scene();
  motionScene.add(motionMesh);

  const drawShadow = () => {
    stage.renderer.setRenderTarget(stage.shadow);
    stage.renderer.render(shadowScene, stage.camera);
  };

  // The sheet being drawn, and the three textures its points go into at every frame
  let sheet = null;
  let maps = null;
  const use = (next) => {
    sheet = next;
    if (maps && maps[0].image.width === sheet.across && maps[0].image.height === sheet.up) return;
    maps?.forEach((map) => map.dispose());
    maps = [nowMap, beforeMap, faceMap].map((node) => {
      const map = new THREE.DataTexture(new Float32Array(sheet.across * sheet.up * 4), sheet.across, sheet.up, THREE.RGBAFormat, THREE.FloatType);
      node.value = map;
      return map;
    });
    grid.value.set(sheet.across - 1, sheet.up - 1);
  };

  // How the sheet comes down is worked out ahead, while nothing moves, so a press starts at once
  let ahead = null;
  let running = false;
  const fits = () => ahead && ahead.width === view.width && ahead.height === view.height;
  const work = () => {
    const fall = slumpSheet({ width: view.width, height: view.height, tall: PANE_HEIGHT, eye: view.distance.value });
    return { width: view.width, height: view.height, ...fall, bends: bending(fall) };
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

  const sound = createSound({
    thud1: 'audio/pane-thud-1.mp3',
    thud2: 'audio/pane-thud-2.mp3',
    crack: 'audio/windscreen-crack.mp3',
    cracks: 'audio/laminate-cracks.mp3',
    crunch: 'audio/glass-crunch.mp3',
    drop1: 'audio/glass-bag-drop-1.mp3',
    drop2: 'audio/glass-bag-drop-2.mp3',
  });

  // The sound of a break on the side of `direction`: the blow and the cracks it sends out, the sheet
  // crunching as it folds, and the sheet landing
  const score = (direction) => {
    sound.hush();
    // Heard where the blow is
    const struck = direction * 0.4;
    sound.play(oneOf(['thud1', 'thud2']), { rate: between(0.9, 1.05), pan: struck });
    sound.play('crack', { rate: between(0.95, 1.06), pan: struck });
    // The rings of cracks that follow
    for (let i = 0; i < 2; i++) {
      const [from, lasts] = oneOf(TICKS);
      sound.play('cracks', { after: between(RADIAL, RELEASE), from, lasts, gain: between(0.3, 0.5), rate: between(0.9, 1.2), pan: struck });
    }

    // The glass crunches when the sheet's bends change: the crunches are spread over the fall as the
    // bending is, each as loud as the sheet is bending then. None outlasts the landing by more than a
    // moment.
    const lands = RELEASE + sheet.duration + FLOOR;
    const all = sheet.bends.reduce((sum, [, much]) => sum + much, 0);
    const first = Math.floor(Math.random() * CRUNCHES.length);
    let done = 0;
    let heard = 0;
    for (const [at, much] of sheet.bends) {
      done += much;
      while (heard < CRUNCHES_HEARD && done >= ((heard + 0.5) * all) / CRUNCHES_HEARD) {
        const [from, lasts] = CRUNCHES[(first + heard) % CRUNCHES.length];
        const after = RELEASE + at + between(-0.02, 0.02);
        const rate = between(0.9, 1.12);
        const pan = direction * between(-0.3, 0.5);
        sound.play('crunch', { after, from, lasts: Math.min(lasts, (lands + 0.15 - after) * rate), gain: 0.25 + 0.3 * much, rate, rise: 0.02, fall: 0.08, pan });
        // Every other one with the crackle of glass on its film
        if (heard % 2 === 0) {
          const [crackle, long] = oneOf(CRACKLES);
          sound.play('cracks', { after: after + between(0, 0.05), from: crackle, lasts: long, gain: 0.45, rate: between(0.9, 1.15), pan });
        }
        heard++;
      }
    }

    sound.play(oneOf(['drop1', 'drop2']), { after: lands, gain: 0.5, rate: between(0.88, 1), pan: direction * -0.1 });
  };

  // Hits the pane on the side of `direction` and lets `falling` come down. Returns how long it takes.
  const begin = ({ from, to, direction }, falling) => {
    const broken = shape(view.width, view.height, direction);
    const count = fill(data, broken);
    numbers.needsUpdate = true;
    whole.instanceCount = count;
    fronts.instanceCount = count;
    use(falling);
    crumble(dust, broken, sheet, direction, view.distance.value);
    for (const name of Object.keys(dust)) dustGeometry.getAttribute(name).needsUpdate = true;

    impact.value.set(broken.impact.x, broken.impact.y);
    far.value = broken.far;
    unit.value = broken.unit;
    side.value = direction;
    thick.value = THICKNESS * view.height;
    gap.value = GAP * view.height;
    gravity.value = (9.81 / PANE_HEIGHT) * view.height;
    dentDeep.value = DENT * view.height;
    dentReach.value = DENT_REACH * view.height;

    pane.value = textures[from];
    stage.crop(paneCrop.value, from);
    stage.show(to);
    stage.under.shade.value = 0.42;
    stage.before = drawShadow;
    stage.moving = motionScene;
    for (const each of layers) each.visible = true;
    laminated.update(0);
    return RELEASE + sheet.duration;
  };

  const laminated = {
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
      running = true;
      if (!fits()) ahead = work();
      const duration = begin(change, ahead);
      score(change.direction);
      return duration;
    },

    update(seconds) {
      time.value = seconds;
      const [now, before, faces] = maps;
      pose(sheet, seconds - RELEASE, now.image.data);
      pose(sheet, seconds - RELEASE - SHUTTER, before.image.data);
      face(sheet, now.image.data, faces.image.data);
      for (const map of maps) map.needsUpdate = true;
      stage.render();
    },

    end() {
      running = false;
      for (const each of layers) each.visible = false;
      stage.under.shade.value = 0;
      stage.before = null;
      stage.moving = null;
      stage.render();
      prepare();
    },
  };

  // One pane drawn and put away while the page loads, so the shaders are ready for the first press
  begin({ from: 0, to: 0, direction: 1 }, still(view.width, view.height));
  laminated.end();
  return laminated;
}
