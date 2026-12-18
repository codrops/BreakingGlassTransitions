// Glass breaking onto the table: the layer over the current picture is a pane of glass standing on the
// table of the next picture, at the front of the frame. It's hit from the viewer's side, cracks as in
// js/glass.js, and its shards fall into the room. Those thrown far enough land on the table, bounce,
// tip over, slide and come to lie flat on it, in the picture's own perspective; the rest drop in front
// of the table, out of the frame. What lies on the table stays there as part of the picture, and breaks
// away with it at the next change.
//
// js/cracks.js works out the shards and js/tumble.js how each one falls and lands. Here each shard is a
// slab of glass in one mesh; where it is comes from a texture js/tumble.js's numbers are written into at
// every frame. A shard carries its piece of the picture until it lets go, then clears: loose glass shows
// what is behind it, and mirrors the room.
//
// Space is the stage's: CSS px from the viewport's centre, y up, z towards the viewer. Times in seconds.

import * as THREE from './three.webgpu.js';
import {
  Fn,
  attribute,
  cameraPosition,
  cross,
  dot,
  float,
  floor,
  fract,
  fwidth,
  int,
  ivec2,
  length,
  max,
  min,
  mix,
  normalize,
  pow,
  reflect,
  refract,
  select,
  sin,
  smoothstep,
  texture,
  uniform,
  uv,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from './three.tsl.js';
import { crackPattern, reaches, smooth } from './cracks.js';
import { seeded } from './random.js';
import { GREEN, KEY, LAMP, chipLight, constant, crackArrives, reflects, room, spin, wander } from './room.js';
import { CLINKS, between, createSound, oneOf } from './sound.js';
import { SHUTTER } from './stage.js';
import { createTumble } from './tumble.js';

// The height in metres the viewport stands for: with it, things fall as fast as they would on a pane
// that size
const PANE_HEIGHT = 1.5;
// As shares of the viewport's height: the glass's thickness, and how far behind its surface the picture
// sits (what refraction shifts it by as a shard turns)
const THICKNESS = 0.0042;
const DEPTH = 0.035;
// The chips the blow throws off
const CHIPS = 280;
// How long the glass on the table has to come to rest after the last shard reaches it
const SETTLE = 1.2;
// The shortest and the longest wait between two landings heard, in seconds: glass coming down on a
// table is a clatter, not every shard on its own
const HEARD_EVERY = [0.028, 0.07];

// What each picture's camera saw, as shares of the picture from its left and its top: the height of
// the table's horizon and of its back edge, where the stone's left and right sides are, the lowest
// point where the stone meets the table (with a little room), and the way the light travels (to the
// right, up, into the picture). In the order of the pictures in the page.
const ROOMS = [
  { horizon: 0.72, back: 0.882, stone: [0.26, 0.76], front: 0.955, light: [-0.5, -1, 0.1] },
  { horizon: 0.69, back: 0.848, stone: [0.42, 0.6], front: 0.915, light: [-0.45, -1, 0.1] },
  { horizon: 0.745, back: 0.804, stone: [0.34, 0.575], front: 0.865, light: [-0.4, -1, 0] },
  { horizon: 0.63, back: 0.77, stone: [0.245, 0.8], front: 0.845, light: [0.2, -1, 0] },
  { horizon: 0.66, back: 0.787, stone: [0.38, 0.67], front: 0.89, light: [0.5, -1, 0] },
  { horizon: 0.66, back: 0.804, stone: [0.29, 0.66], front: 0.89, light: [0.5, -1, 0.1] },
];

// The table of a picture, for a viewport: the directions `up` from it and `into` the room along it, a
// point of it (`origin`: it meets the pane at the bottom of the frame), how far into the room it's in
// sight (`back`), how far the stone's foot is (`front`), between which places across the viewport the
// stone stands (`stone`), and `reach(across, radius)`: how far into the room the centre of a shard of
// that radius may lie, so that it's never behind the stone, on it or against it, nor past the table's
// back edge.
function tableOf(look, crop, { width, height, eye }) {
  const unit = height / 900;
  const acrossAt = (share) => ((share - 0.5) * width) / crop.x;
  const upAt = (share) => ((0.5 - share) * height) / crop.y;
  // No horizon so low that the table would be seen from under it
  const horizon = Math.max(upAt(look.horizon), -0.42 * height);
  const norm = Math.hypot(eye, horizon);
  const into = [0, horizon / norm, -eye / norm];
  const up = [0, eye / norm, horizon / norm];
  // How far into the room the table is at a height of the viewport
  const depthAt = (y) => (y <= -height / 2 ? 0 : (norm * (y + height / 2)) / Math.max(horizon - y, 0.001));
  const back = Math.min(depthAt(upAt(look.back)), 1.3 * height);
  const front = Math.min(depthAt(upAt(look.front)), back);
  const stone = look.stone.map(acrossAt);
  // The stone's place across the table is wider the further in it is
  const wider = 1 + back / norm;
  const light = look.light;
  return {
    up,
    into,
    origin: [0, -height / 2, 0],
    back,
    front,
    stone,
    // Where a shadow falls, per px of height above the table
    thrown: [light[0] / -light[1], (into[1] * light[2]) / -light[1], (into[2] * light[2]) / -light[1]],
    // How much flatter than it is the table looks from the camera
    flat: Math.max((height / 2 + horizon) / eye, 0.1),
    // How high above the table, and how far into the room, a point of the pane is
    high: (y) => up[1] * (y + height / 2),
    deep: (y) => into[1] * (y + height / 2),
    reach(across, radius) {
      const edge = radius + 14 * unit;
      const behind = across > Math.min(stone[0], stone[0] * wider) - edge && across < Math.max(stone[1], stone[1] * wider) + edge;
      return behind ? front - radius - 60 * unit : back - radius - 30 * unit;
    },
  };
}

// Where a shard's weight is: the pattern's `centre`, unless that lies outside the glass. A few outlines
// in ten thousand cross themselves, and there parts of the outline count against others, which can put
// the centre far off: such a shard would hang from its lowest corner and never fall over. Then it's the
// middle of the fan of triangles from the corners' average, every one of them counted as glass.
function weightOf({ corners, centre }) {
  let inside = false;
  for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
    const [a, b] = [corners[i], corners[j]];
    if (a.y > centre.y !== b.y > centre.y && centre.x < ((b.x - a.x) * (centre.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  if (inside) return centre;
  const mx = corners.reduce((sum, corner) => sum + corner.x, 0) / corners.length;
  const my = corners.reduce((sum, corner) => sum + corner.y, 0) / corners.length;
  let total = 0;
  let x = 0;
  let y = 0;
  corners.forEach((p, i) => {
    const q = corners[(i + 1) % corners.length];
    const area = Math.abs((p.x - mx) * (q.y - my) - (q.x - mx) * (p.y - my));
    total += area;
    x += (area * (mx + p.x + q.x)) / 3;
    y += (area * (my + p.y + q.y)) / 3;
  });
  return total ? { x: x / total, y: y / total } : { x: mx, y: my };
}

// The two meshes' numbers, and the shards as js/tumble.js takes them. Every vertex of the pane carries
// its shard's number and the edge its triangle ends on; a chip's vertex carries the chip's motion.
function build({ shards, far, unit }, { impact, width, height, rand, table }) {
  const gravity = (9.81 / PANE_HEIGHT) * height;
  const thick = THICKNESS * height;

  const buffers = (count, names) => {
    const data = { position: new Float32Array(count * 3) };
    for (const name of names) data[name] = new Float32Array(count * 4);
    return data;
  };
  let count = 0;
  for (const shard of shards) count += shard.corners.length * 12;
  const pane = buffers(count, [
    'aCentre', // the shard's centre x, y; when it cracks; when it lets go
    'aBody', // the shard's number; nothing; a random number
    'aEdge', // the edge's outward direction x, y; the way to it (1 at the centre, 0 on it; across a side, 0 front to 1 back); the centre's distance from it
    'aCrack', // the crack's speed; its delay; 1 for a crack, 0 for the pane's border; the part (0 front, 1 back, 2 side)
  ]);
  const chips = buffers(CHIPS * 3, [
    'aCentre', // the chip's centre x, y; nothing; when it's thrown
    'aVelocity', // its push x, y, z
    'aSpin', // the axis it spins around; how fast
    'aBody', // nothing; its size; a random number; 1 for the corner that trails behind the other two
  ]);

  let at = 0;
  const put = (data, x, y, z, fields) => {
    data.position.set([x, y, z], at * 3);
    for (const [name, values] of Object.entries(fields)) data[name].set(values, at * 4);
    at++;
  };

  // How long something let go at a place takes to reach the table, and how fast it has to go into the
  // room to land `target` far in
  const flight = (x, y, upward) => {
    const rise = upward * table.up[1];
    const lasts = (rise + Math.sqrt(rise * rise + 2 * gravity * Math.max(table.high(y), 0))) / gravity;
    return { lasts, inward: (target) => (target - table.deep(y)) / Math.max(lasts, 0.05) - upward * table.into[1] };
  };

  const bodies = [];
  let last = 0;
  shards.forEach((shard, number) => {
    const { corners } = shard;
    const centre = weightOf(shard);
    const size = Math.sqrt(shard.area);
    const dx = centre.x - impact.x;
    const dy = centre.y - impact.y;
    const reach = Math.hypot(dx, dy) || 1;
    // 1 at the impact, gone a few shards out: how much of the blow this shard takes
    const near = Math.exp(-reach / (130 * unit));
    const big = smooth(40 * unit, 260 * unit, size);

    // It's a shard once the cracks around it have all run past
    let cracked = 0;
    let radius = 0;
    corners.forEach((corner, i) => {
      const next = corners[(i + 1) % corners.length];
      radius = Math.max(radius, Math.hypot(corner.x - centre.x, corner.y - centre.y));
      if (corner.edge.crack) cracked = Math.max(cracked, reaches(corner, corner.edge, impact, far), reaches(next, corner.edge, impact, far));
    });

    // Then it hangs: hardly at all at the impact, longer the further out, and longest where the pane's
    // border holds it
    let hang = 0.025 + 0.52 * (reach / far) ** 0.85 + (rand() - 0.35) * (0.05 + 0.2 * (reach / far)) + big * 0.08;
    if (shard.atBorder) hang += 0.1 + rand() * 0.26;
    const release = cracked + Math.max(hang, 0.012);

    // The blow throws the nearest shards out from the impact, and all of them into the room: far in
    // near the impact, a little way further out. Where a shard is headed is somewhere it may lie; the
    // rest just tip and drop in front of the table, out of the frame.
    const kick = near * (0.45 + rand() * 0.9) * 560 * unit;
    const across = (dx / reach) * kick + (rand() - 0.5) * 60 * unit * (near + 0.15);
    const upward = (dy / reach) * kick + (rand() - 0.3) * 70 * unit * (near + 0.1);
    const { lasts, inward } = flight(centre.x, centre.y, upward);
    // A shard lands on a corner and falls over, as far as it is long: it's thrown short of where it
    // may lie by that much
    const space = table.reach(centre.x + across * lasts, radius) - radius;
    const thrown = rand() < 0.42 + 0.5 * Math.sqrt(near) && space > radius * 0.5;
    const target = thrown
      ? (radius * 0.35 + (space - radius * 0.35) * rand() ** 1.5 * (0.4 + 0.6 * Math.min(near * 1.5, 1))) * 0.78
      : -(radius * 0.7 + rand() * 0.2 * height);
    const most = (250 + 1400 * near) * unit;
    const push = Math.min(Math.max(inward(target), -most), most);
    const velocity = [across, upward + table.into[1] * push, table.into[2] * push];
    // Small shards tumble fast, about any axis; big ones turn over slowly, top into the room
    const rate = (1.1 + 15 * Math.exp(-size / (58 * unit))) * (0.6 + rand() * 0.8);
    const around = rand() * Math.PI * 2;
    const axis = new THREE.Vector3(Math.cos(around), Math.sin(around), (rand() - 0.5) * 0.7);
    axis.lerp(new THREE.Vector3(-1, (rand() - 0.5) * 0.8, (rand() - 0.5) * 0.4), big * 0.7).normalize();
    // As it cracks, each shard tips a little, by a degree or two near the impact: what breaks the
    // picture up along the cracks. A long shard tips less, so its ends stay put and no gap opens.
    const tip = Math.min((0.012 + 0.03 * near) * (0.5 + rand()), (1.2 * unit) / radius);
    const tipAround = rand() * Math.PI * 2;

    bodies.push({
      corners,
      centre,
      area: shard.area,
      radius,
      cracked,
      release,
      tip: [Math.cos(tipAround) * tip, Math.sin(tipAround) * tip],
      velocity,
      spin: [axis.x * rate, axis.y * rate, axis.z * rate],
    });
    last = Math.max(last, release + lasts);

    const fields = { aCentre: [centre.x, centre.y, cracked, release], aBody: [number, 0, rand(), 0] };
    corners.forEach((p, i) => {
      const q = corners[(i + 1) % corners.length];
      const span = Math.hypot(q.x - p.x, q.y - p.y) || 1;
      // The outline runs anticlockwise, so this points out of the shard
      const out = [(q.y - p.y) / span, -(q.x - p.x) / span];
      const inset = Math.max((p.x - centre.x) * out[0] + (p.y - centre.y) * out[1], 0.01);
      const vertex = (x, y, z, way, part) =>
        put(pane, x, y, z, { ...fields, aEdge: [out[0], out[1], way, inset], aCrack: [p.edge.speed, p.edge.delay, p.edge.crack, part] });
      // The front and the back, as fans around the centre
      vertex(centre.x, centre.y, 0, 1, 0);
      vertex(p.x, p.y, 0, 0, 0);
      vertex(q.x, q.y, 0, 0, 0);
      vertex(centre.x, centre.y, -thick, 1, 1);
      vertex(q.x, q.y, -thick, 0, 1);
      vertex(p.x, p.y, -thick, 0, 1);
      // The broken side under this edge
      vertex(p.x, p.y, 0, 0, 2);
      vertex(p.x, p.y, -thick, 1, 2);
      vertex(q.x, q.y, -thick, 1, 2);
      vertex(p.x, p.y, 0, 0, 2);
      vertex(q.x, q.y, -thick, 1, 2);
      vertex(q.x, q.y, 0, 0, 2);
    });
  });

  // The chips: tiny triangles of glass. Most are thrown from the impact point in the first moments;
  // the rest come off the cracks around it a little later, as the shards there work loose. One corner
  // of each trails behind the other two by the time the shutter is open, which draws a fast chip as
  // the streak a camera would see. They fly into the room too, no further than a shard may lie.
  at = 0;
  for (let i = 0; i < CHIPS; i++) {
    const late = rand() < 0.28;
    const around = rand() * Math.PI * 2;
    const out = (late ? 16 + rand() * 170 : rand() ** 0.6 * 12) * unit;
    const centre = {
      x: Math.min(Math.max(impact.x + Math.cos(around) * out, -width / 2), width / 2),
      y: Math.min(Math.max(impact.y + Math.sin(around) * out, -height / 2), height / 2),
    };
    const release = late ? 0.03 + rand() * 0.3 : 0.004 + rand() * 0.05;
    const force = late ? 0.22 : 1;
    const way = around + (rand() - 0.5) * 0.9;
    const speed = (110 + rand() ** 2 * 1350) * unit * force;
    const across = Math.cos(way) * speed;
    const upward = Math.sin(way) * speed + rand() * 260 * unit * force;
    const { lasts, inward } = flight(centre.x, centre.y, upward);
    const push = Math.min((150 + rand() * 1500) * unit * force, inward(table.reach(centre.x + across * lasts, 0) * 0.9));
    const axis = new THREE.Vector3(rand() - 0.5, rand() - 0.5, (rand() - 0.5) * 0.6).normalize();
    // Mostly dust, a few larger
    const radius = (0.5 + rand() ** 3 * 2.4) * unit;
    const fields = {
      aCentre: [centre.x, centre.y, 0, release],
      aVelocity: [across, upward + table.into[1] * push, table.into[2] * push, 0],
      aSpin: [axis.x, axis.y, axis.z, 16 + rand() * 36],
    };
    const random = rand();
    const turn = rand() * Math.PI * 2;
    for (let j = 0; j < 3; j++) {
      const angle = turn + (j / 3) * Math.PI * 2 + (rand() - 0.5) * 0.9;
      const reach = radius * (0.6 + rand() * 0.8);
      put(chips, centre.x + Math.cos(angle) * reach, centre.y + Math.sin(angle) * reach, 0, {
        ...fields,
        aBody: [0, radius, random, j === 2 ? 1 : 0],
      });
    }
  }

  const geometry = (data) => {
    const made = new THREE.BufferGeometry();
    made.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
    for (const name of Object.keys(data).slice(1)) made.setAttribute(name, new THREE.BufferAttribute(data[name], 4));
    return made;
  };
  return { pane: geometry(pane), chips: geometry(chips), bodies, duration: last + SETTLE };
}

export default function createTabletop(stage) {
  const { view, textures, under } = stage;

  const time = uniform(0);
  const impact = uniform(new THREE.Vector2());
  const far = uniform(1); // from the impact to the pane's far corner
  const unit = uniform(1); // 1 on a viewport 900px tall
  const thick = uniform(1);
  const depth = uniform(1);
  // The table: the directions up from it and into the room, where it is along each, how far in it ends
  // and the stone stands, the stone's place across the viewport, the pull of gravity and where a shadow
  // falls per px of height
  const tableUp = uniform(new THREE.Vector3(0, 1, 0));
  const tableInto = uniform(new THREE.Vector3(0, 0, -1));
  const tableAt = uniform(0);
  const paneAt = uniform(0);
  const tableBack = uniform(1);
  const stoneFront = uniform(1);
  const stone = uniform(new THREE.Vector2());
  const pull = uniform(new THREE.Vector3());
  const thrown = uniform(new THREE.Vector3());
  // The picture on the glass: one of the gallery's, or the frame as it was with the glass of the break
  // before lying on its table (`kept`, 1 when it is that)
  const pane = texture(textures[0]);
  const paneCrop = uniform(new THREE.Vector2(1, 1));
  const still = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  const stillMap = texture(still.texture);
  const kept = uniform(0);
  // Every shard's place and turn, now and when the shutter opened: a row of four texels each
  const blank = (rows) => {
    const map = new THREE.DataTexture(new Float32Array(rows * 16), 4, rows, THREE.RGBAFormat, THREE.FloatType);
    map.needsUpdate = true;
    return map;
  };
  const poses = texture(blank(1));
  const shadowMap = texture(stage.shadow.texture);

  const aCentre = attribute('aCentre', 'vec4');
  const aBody = attribute('aBody', 'vec4');
  const aEdge = attribute('aEdge', 'vec4');
  const aCrack = attribute('aCrack', 'vec4');
  const aVelocity = attribute('aVelocity', 'vec4');
  const aSpin = attribute('aSpin', 'vec4');
  const cracksAt = aCentre.z;
  const letsGoAt = aCentre.w;
  const part = aCrack.w;

  // From the vertex shader to the fragment shader
  const vRest = varyingProperty('vec2', 'vRest'); // the point's place on the unbroken pane
  const vPoint = varyingProperty('vec3', 'vPoint'); // where it is now
  const vNormal = varyingProperty('vec3', 'vNormal'); // the way its face points now
  const vFace = varyingProperty('vec3', 'vFace'); // the way the shard's front points now
  const vEdge = varyingProperty('vec3', 'vEdge'); // the way its edge points now
  const vEye = varyingProperty('vec3', 'vEye'); // towards the camera, as the shard sees it
  const vShade = varyingProperty('float', 'vShade');
  const vFoot = varyingProperty('vec2', 'vFoot'); // a shadow's place across the viewport, and how far into the room
  const vMotion = varyingProperty('vec3', 'vMotion');
  const vStreak = varyingProperty('float', 'vStreak');

  // Where a vertex is: its shard's place, and its own place in the shard turned the way the shard is.
  // Until the crack reaches its shard that is its place on the pane, so the unbroken pane is exactly
  // the flat picture.
  const rest = attribute('position', 'vec3');
  const centre = vec3(aCentre.xy, thick.mul(-0.5));
  const row = int(aBody.x.add(0.5));
  const turnBy = (turn, v) => v.add(cross(turn.xyz, cross(turn.xyz, v).add(v.mul(turn.w))).mul(2));
  // `when`: 0 for now, 2 for when the shutter opened
  const placed = (when) => {
    const turn = poses.load(ivec2(when + 1, row)).toVar();
    const point = poses.load(ivec2(when, row)).xyz.add(turnBy(turn, rest.sub(centre))).toVar();
    return { point, turn };
  };
  // A point's place on screen, and how much nearer than the pane it looks
  const nearness = (point) => view.distance.div(max(view.distance.sub(point.z), view.distance.mul(0.05)));
  const onScreen = (point) => point.xy.mul(nearness(point));
  // How high over the table a point is, and how far into the room
  const highOf = (point) => dot(point, tableUp).sub(tableAt);
  const deepOf = (point) => dot(point, tableInto).sub(paneAt);
  // 1 where the stone stands, across the viewport
  const atStone = (x) => smoothstep(stone.x.sub(unit.mul(30)), stone.x, x).mul(smoothstep(stone.y, stone.y.add(unit.mul(30)), x).oneMinus());
  // The back and the sides are folded away until the shard lets go
  const folded = part.greaterThan(0.5).and(time.lessThan(letsGoAt));

  // A picture's uv for a point of the viewport
  const cover = (point, crop) => point.div(view.size).mul(crop).add(0.5);
  // The way a line of sight runs sideways inside the glass, per px of depth, for an eye in front of it
  const sight = (eye) => {
    const inside = refract(vec3(eye.xy, eye.z.abs()).negate(), vec3(0, 0, 1), float(1 / 1.5));
    return inside.xy.div(inside.z.abs());
  };
  // What glass mirrors from a point in a direction. Into the room that is the picture underneath: the
  // table where the line reaches it, or what stands on it (the stone, or the wall behind the table,
  // `wall` far in). Back towards the viewer it's the room of js/room.js, `lights` bright.
  const seen = (from, ray, wall, level, lights = 1) => {
    const along = dot(ray, tableInto);
    const toWall = wall.sub(deepOf(from)).max(0).div(max(along, 0.0001));
    const toTable = highOf(from).max(0).div(max(dot(ray, tableUp).negate(), 0.0001));
    const there = onScreen(from.add(ray.mul(min(toWall, toTable))));
    return mix(room(ray).mul(lights), under.map.sample(cover(there, under.crop)).level(level).rgb, smoothstep(0, 0.2, along));
  };

  const material = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  material.positionNode = Fn(() => {
    const { point, turn } = placed(0);
    point.assign(select(folded, centre, point));
    const normal = select(
      part.lessThan(0.5),
      vec3(0, 0, 1),
      select(part.lessThan(1.5), vec3(0, 0, -1), vec3(aEdge.xy, 0)),
    );
    vRest.assign(rest.xy);
    vPoint.assign(point);
    vNormal.assign(turnBy(turn, normal));
    vFace.assign(turnBy(turn, vec3(0, 0, 1)));
    vEdge.assign(turnBy(turn, vec3(aEdge.xy, 0)));
    vEye.assign(turnBy(vec4(turn.xyz.negate(), turn.w), cameraPosition.sub(point)));
    return point;
  })();
  material.colorNode = Fn(() => {
    const isBack = part.greaterThan(0.5).and(part.lessThan(1.5));
    const isSide = part.greaterThan(1.5);
    // 0 → 1 as the shard cracks, as it lets go, and as it clears
    const cracked = smoothstep(cracksAt, cracksAt.add(0.02), time);
    const loose = smoothstep(letsGoAt, letsGoAt.add(0.06), time);
    const clear = smoothstep(letsGoAt.add(0.02), letsGoAt.add(0.3), time);

    const toEye = normalize(cameraPosition.sub(vPoint)).toVar();
    const normal = normalize(vNormal).toVar();
    normal.assign(select(dot(normal, toEye).lessThan(0), normal.negate(), normal));
    const facing = max(dot(normal, toEye), 0);
    const mirrored = reflect(toEye.negate(), normal);
    const green = vec3(...GREEN);
    const where = onScreen(vPoint).toVar();
    const wall = mix(tableBack, stoneFront, atStone(where.x)).toVar();

    // The picture sits a little behind the glass's surface, so it shifts as the shard turns, by as much
    // as glass bends the line of sight. Measured against the unbroken pane, where there's no shift. From
    // behind, the picture is right there.
    const through = sight(normalize(vEye)).toVar();
    const shift = through.sub(sight(normalize(cameraPosition.sub(vec3(vRest, 0))))).mul(depth);
    const at = vRest.add(shift.mul(select(isBack, 0, 1))).toVar();
    const printed = mix(pane.sample(cover(at, paneCrop)).rgb, stillMap.sample(stage.drawn(cover(at, vec2(1)))).rgb, kept);
    // Once loose, the glass clears: what shows in it is what is behind it, in the shadow the glass
    // throws on it
    const shaded = shadowMap.sample(stage.drawn(cover(where, vec2(1)))).r.mul(under.shade).oneMinus();
    const picture = mix(printed, under.map.sample(cover(where, under.crop)).rgb.mul(shaded), clear);
    const dim = mix(
      pane.sample(cover(vRest, paneCrop)).level(5).rgb,
      under.map.sample(cover(where, under.crop)).level(5).rgb,
      clear,
    );

    // The face: what shows through faintly green glass, and over it what the glass mirrors. While it
    // carries the picture, a shard is lighter or darker as it turns to the lamp or away from it. Clear
    // glass mirrors with both its faces.
    const lamp = max(dot(normal, constant(LAMP)), 0).div(LAMP.z).mul(0.4).add(0.6);
    const tinted = picture
      .mul(mix(vec3(1), vec3(0.955, 1, 0.972), cracked))
      .mul(mix(1, lamp, cracked.mul(clear.oneMinus())))
      .mul(select(isBack, mix(0.8, 1, clear), 1))
      .toVar();
    const shine = reflects(mix(0.04, 0.075, clear), facing).mul(cracked);
    const reflection = seen(vPoint, mirrored, wall, 1.5, 0.5).mul(shine);
    const face = tinted.mul(shine.oneMinus()).add(reflection).toVar();

    // Crushed white at the impact point
    const reach = length(vRest.sub(impact));
    const crushed = smoothstep(unit.mul(3), unit.mul(22), reach).oneMinus().mul(cracked);
    const grain = fract(sin(dot(floor(vRest.mul(2.5)), vec2(12.9898, 78.233))).mul(43758.5453));
    face.assign(mix(face, vec3(0.78, 0.86, 0.83).mul(grain.mul(0.9).add(0.35)), crushed.mul(0.75)));

    const edge = normalize(vEdge);
    const lit = max(dot(edge, constant(KEY)), 0);
    const along = dot(vRest, vec2(aEdge.y.negate(), aEdge.x));
    const fromEdge = aEdge.z.mul(aEdge.w);
    const soft = length(fwidth(vRest)).mul(0.6).max(0.05);
    const which = fract(sin(aCrack.x.mul(127.1).add(aCrack.y.mul(3117))).mul(43758.5453));
    const stretch = sin(along.mul(0.043).add(which.mul(40))).mul(sin(along.mul(0.0171).add(which.mul(71)))).mul(0.5).add(0.5);

    // Through the front of a loose shard, near an edge that leans away, the line of sight leaves by the
    // broken side instead of going on through: the band of rough, lit green that gives glass its
    // thickness. It widens as the shard turns and is gone face on.
    const leaves = dot(through, aEdge.xy).mul(thick);
    const inner = smoothstep(fromEdge.sub(soft), fromEdge.add(soft), leaves).mul(loose).mul(select(isBack, 0, 1));
    const deep = fromEdge.div(max(leaves, 0.001)).clamp(0, 1);
    const uneven = along.add(aBody.z.mul(900));
    const ripple = wander(uneven.mul(0.27).add(deep.mul(1.5)));
    const brokenSide = dim
      .mul(vec3(0.42, 0.8, 0.62))
      .mul(mix(0.45, 1.15, ripple))
      .mul(mix(1, 0.7, deep))
      .add(green.mul(lit.mul(lit).mul(0.9).add(0.05)).mul(ripple));
    face.assign(mix(face, brokenSide.mul(shine.oneMinus()).add(reflection), inner));

    // The edge itself. While the shards still touch it's a hairline, shown as the crack runs past:
    // light where the break faces the softbox, a shade darker where it faces away, stronger along some
    // stretches than others and near the impact. Once the shard is loose it's the corner of the glass,
    // which lights up where it mirrors a light.
    const arrives = crackArrives(reach, far, aCrack.x, aCrack.y);
    const shown = max(smoothstep(arrives, arrives.add(0.006), time).mul(aCrack.z), loose);
    const width = mix(0.5, 0.8, loose);
    const band = smoothstep(width.sub(soft), width.add(soft), fromEdge).oneMinus().mul(shown);
    const catches = which.mul(0.5).add(0.5).mul(mix(0.3, 1, stretch)).mul(mix(1, 0.6, reach.div(far).min(1)));
    const hairline = face
      .mul(lit.mul(0.3).add(0.66))
      .add(vec3(0.86, 1, 0.94).mul(pow(lit, 1.5).mul(1.2).add(0.07)).mul(catches));
    const corner = normalize(normal.add(edge.mul(1.1)));
    const chipped = smoothstep(0.45, 0.8, wander(uneven.mul(0.06).add(31)));
    const rim = tinted
      .mul(0.55)
      .add(green.mul(pow(lit, 2).mul(0.6)).mul(mix(0.2, 1, chipped)))
      .add(seen(vPoint, reflect(toEye.negate(), corner), wall, 3).mul(reflects(0.07, max(dot(corner, toEye), 0))).mul(mix(0.1, 1.2, chipped)));
    face.assign(mix(face, mix(hairline, rim, loose), band));

    // The broken side seen from outside: the deep green of glass seen through its length, tinted by
    // what is around it and lighter at its two rims. A break is rough, with patches as smooth as a
    // mirror that lean every way, so along it the room's lights come and go as sparkles.
    const tangent = normalize(cross(normalize(vFace), edge));
    const lean = wander(uneven.mul(0.19)).sub(0.5).mul(2);
    const roll = wander(uneven.mul(0.33).add(aEdge.z.mul(1.5)).add(57)).sub(0.5).mul(2);
    const smoothPatch = smoothstep(0.6, 0.85, wander(uneven.mul(0.11).add(113)));
    const rough = normalize(normal.add(tangent.mul(lean.mul(0.6))).add(normalize(vFace).mul(roll.mul(0.45))));
    const rims = smoothstep(0, 0.42, min(aEdge.z, aEdge.z.oneMinus())).oneMinus();
    const side = dim
      .mul(vec3(0.2, 0.5, 0.38))
      .mul(rims.mul(0.5).add(0.3))
      .add(vec3(0.006, 0.03, 0.02))
      .add(seen(vPoint, reflect(toEye.negate(), rough), wall, 3).mul(reflects(0.05, max(dot(rough, toEye), 0))).mul(mix(0.12, 1, smoothPatch)))
      .add(green.mul(pow(lit, 2).mul(0.25)).mul(mix(0.3, 1, smoothPatch)));

    return vec4(select(isSide, side, face), 1);
  })();

  // The same shards again, flat on the table where the picture's light throws their shadow, drawn
  // white into the stage's shadow: fainter the higher the shard is and once it has cleared, and none
  // on the stone or past the table's back edge. Only the fronts of loose shards cast it. Where two
  // overlap, the darker counts.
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
    const { point } = placed(0);
    const high = highOf(point).max(0);
    const foot = point.sub(tableUp.mul(high)).add(thrown.mul(high)).toVar();
    const clear = smoothstep(letsGoAt.add(0.02), letsGoAt.add(0.3), time);
    vShade.assign(smoothstep(letsGoAt, letsGoAt.add(0.1), time).mul(mix(0.62, 0.3, clear)).div(high.div(unit.mul(110)).add(1).pow(2)));
    vFoot.assign(vec2(onScreen(foot).x, deepOf(foot)));
    return select(part.greaterThan(0.5), poses.load(ivec2(0, row)).xyz, foot);
  })();
  shadowMaterial.colorNode = Fn(() => {
    const ends = mix(tableBack, stoneFront, atStone(vFoot.x));
    return vec4(vec3(vShade.mul(smoothstep(ends.sub(unit.mul(24)), ends, vFoot.y).oneMinus())), 1);
  })();

  // And once more for the stage's camera: how each shard moves on screen while the shutter is open,
  // and how near it is
  const motionMaterial = new THREE.NodeMaterial();
  motionMaterial.side = THREE.DoubleSide;
  motionMaterial.blending = THREE.NoBlending;
  motionMaterial.positionNode = Fn(() => {
    const { point } = placed(0);
    const before = placed(2);
    vMotion.assign(vec3(onScreen(point).sub(onScreen(before.point)), nearness(point)));
    return select(folded, centre, point);
  })();
  motionMaterial.fragmentNode = vec4(vMotion, 1);

  // The chips: glass too small to show anything through it, so only the light it mirrors is drawn,
  // added to what's behind. A chip glints whenever it turns roughly towards a light, and is gone when
  // it reaches the table.
  const chipMaterial = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  chipMaterial.positionNode = Fn(() => {
    const flown = (now) => {
      const since = max(now.sub(letsGoAt), 0).toVar();
      return { since, moved: aVelocity.xyz.mul(since).add(pull.mul(since).mul(since).mul(0.5)) };
    };
    // The corner that trails is where the chip was when the shutter opened
    const { since, moved } = flown(time.sub(aBody.w.mul(SHUTTER)));
    const local = rest.sub(centre);
    const angle = aSpin.w.mul(since);
    const point = centre.add(spin(local, aSpin.xyz, angle)).add(moved).toVar();
    vPoint.assign(point);
    vNormal.assign(spin(vec3(0, 0, 1), aSpin.xyz, angle));
    // A streak is as bright as its chip, spread over its length
    const speed = length(aVelocity.xy.add(pull.xy.mul(since))).mul(nearness(point));
    vStreak.assign(aBody.y.mul(2).div(aBody.y.mul(2).add(speed.mul(SHUTTER))));
    const down = highOf(centre.add(flown(time).moved)).lessThan(0);
    return select(time.lessThan(letsGoAt).or(down), centre, point);
  })();
  chipMaterial.colorNode = Fn(() => vec4(chipLight(vPoint, vNormal).mul(vStreak), 1))();

  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  const chips = new THREE.Mesh(new THREE.BufferGeometry(), chipMaterial);
  const shadowMesh = new THREE.Mesh(mesh.geometry, shadowMaterial);
  const motionMesh = new THREE.Mesh(mesh.geometry, motionMaterial);
  for (const each of [mesh, chips, shadowMesh, motionMesh]) each.frustumCulled = false;
  mesh.visible = false;
  chips.visible = false;
  stage.scene.add(mesh, chips);
  const shadowScene = new THREE.Scene();
  shadowScene.add(shadowMesh);
  const motionScene = new THREE.Scene();
  motionScene.add(motionMesh);

  const drawShadow = () => {
    stage.renderer.setRenderTarget(stage.shadow);
    stage.renderer.render(shadowScene, stage.camera);
  };
  // The stage's frame as it is, copied for the next pane to carry
  const copyMaterial = new THREE.NodeMaterial();
  copyMaterial.fragmentNode = texture(stage.frame.texture).sample(uv()).level(0);
  copyMaterial.blending = THREE.NoBlending;
  copyMaterial.depthTest = false;
  copyMaterial.depthWrite = false;
  const copy = new THREE.QuadMesh(copyMaterial);
  // Cleared once, so it's never read before anything is drawn into it
  const fit = () => {
    still.setSize(stage.frame.width, stage.frame.height);
    stage.renderer.setRenderTarget(still);
    stage.renderer.clear();
  };
  fit();

  const sound = createSound({
    smash1: 'audio/pane-smash-1.mp3',
    smash2: 'audio/pane-smash-2.mp3',
    landing: 'audio/shards-landing.mp3',
    clinks: 'audio/glass-on-glass.mp3',
  });

  // The break under way: how its shards fall, the numbers the shader reads them from, and what has
  // been heard of it
  let fall = null;
  let data = null;
  let sizes = [];
  let heard = null;
  let clock = 0;
  // Whether glass lies on the table of the picture shown, and which picture that is
  let lying = false;
  let lyingOn = 0;

  // The landings since the last frame, heard as they happen: the loudest of them as a clink, the harder
  // the shard lands and the larger it is the louder, the larger the lower; a large shard is heard
  // whatever else lands with it. And the mass of it once, when a third of the glass is down. Nothing
  // of what a jump ahead in time skips is heard.
  const hear = (skipped) => {
    const hits = fall.hits.splice(0);
    if (skipped) return;
    const scale = unit.value;
    let loudest = null;
    for (const hit of hits) {
      const size = sizes[hit.shard];
      hit.across = Math.min(Math.max(hit.x / (view.width / 2), -1), 1);
      hit.big = smooth(40, 260, size / scale);
      hit.gain = (0.1 + 0.3 * hit.big) * Math.min(Math.max(hit.speed / (1700 * scale), 0.2), 1) * (hit.first ? 1 : 0.55);
      if (hit.first) {
        heard.down += size * size;
        heard.side += hit.across * size * size;
      }
      if (!loudest || hit.gain > loudest.gain) loudest = hit;
    }
    const clink = (hit) => {
      const [from, lasts] = CLINKS[heard.slice++ % CLINKS.length];
      sound.play('clinks', { from, lasts, gain: hit.gain, rate: between(1.12, 1.25) - 0.35 * hit.big + (hit.first ? 0 : 0.1), pan: hit.across * 0.8 });
    };
    if (loudest && clock >= heard.next) {
      clink(loudest);
      heard.next = clock + between(...HEARD_EVERY);
    }
    for (const hit of hits) if (hit !== loudest && hit.first && hit.big > 0.5) clink(hit);
    if (!heard.mass && heard.down > heard.all / 3) {
      heard.mass = true;
      sound.play('landing', { gain: 0.4, rate: between(0.92, 1.05), pan: (heard.side / heard.down) * 0.6 });
    }
  };

  // What still rocks on the table when the transition's time is up goes on until it lies still, a
  // couple of seconds at most; `lieStill` ends that and leaves the glass where it is
  let settling = 0;
  const lieStill = () => {
    cancelAnimationFrame(settling);
    settling = 0;
    fall.settle();
    fall.hits.length = 0;
    fall.write(data, clock, 0);
    poses.value.needsUpdate = true;
    stage.render();
  };
  const settle = (last, until) => {
    settling = requestAnimationFrame((now) => {
      const seconds = clock + Math.min((now - last) / 1000, 1 / 30);
      if (!fall.moving() || seconds > until) return lieStill();
      tabletop.update(seconds);
      settle(now, until);
    });
  };

  // Takes the glass off the table
  const sweep = () => {
    cancelAnimationFrame(settling);
    settling = 0;
    lying = false;
    mesh.visible = false;
    chips.visible = false;
    under.shade.value = 0;
    under.spread.value.set(1, 1);
    stage.before = null;
    stage.moving = null;
  };

  // Breaks the layer showing picture `from` over picture `to` (indices). Returns how long it takes and
  // where across the viewport it was hit (-1 on the left to 1 on the right).
  const begin = ({ from, to }) => {
    const { width, height } = view;
    // With glass lying on its table, the picture on the pane is the frame as it is
    if (settling) lieStill();
    // The gallery can change picture without a break (with reduced motion): then that glass is gone
    lying &&= lyingOn === from;
    if (lying) {
      stage.renderer.setRenderTarget(still);
      copy.render(stage.renderer);
    }
    kept.value = lying ? 1 : 0;
    lyingOn = to;

    const rand = seeded(Math.floor(Math.random() * 2 ** 32));
    // Anywhere on the pane, a little in from its border so the web of cracks shows
    const point = { x: (rand() - 0.5) * width * 0.84, y: (rand() - 0.5) * height * 0.8 };
    const pattern = crackPattern({ width, height, impact: point, rand });
    stage.crop(paneCrop.value, to);
    const table = tableOf(ROOMS[to % ROOMS.length], paneCrop.value, { width, height, eye: view.distance.value });
    const built = build(pattern, { impact: point, width, height, rand, table });
    const gravity = (9.81 / PANE_HEIGHT) * height;
    fall = createTumble({
      shards: built.bodies,
      up: table.up,
      right: [1, 0, 0],
      into: table.into,
      origin: table.origin,
      gravity: table.up.map((part) => part * -gravity),
      thick: THICKNESS * height,
      unit: pattern.unit,
      reach: table.reach,
    });
    sizes = built.bodies.map((body) => Math.sqrt(body.area));
    heard = { all: sizes.reduce((sum, size) => sum + size * size, 0), down: 0, side: 0, next: 0, mass: false, slice: Math.floor(Math.random() * CLINKS.length) };
    clock = 0;
    if (poses.value.image.height !== built.bodies.length) {
      poses.value.dispose();
      poses.value = blank(built.bodies.length);
    }
    data = poses.value.image.data;

    mesh.geometry.dispose();
    chips.geometry.dispose();
    mesh.geometry = built.pane;
    shadowMesh.geometry = built.pane;
    motionMesh.geometry = built.pane;
    chips.geometry = built.chips;
    impact.value.set(point.x, point.y);
    far.value = pattern.far;
    unit.value = pattern.unit;
    thick.value = THICKNESS * height;
    depth.value = DEPTH * height;
    tableUp.value.fromArray(table.up);
    tableInto.value.fromArray(table.into);
    tableAt.value = table.up[1] * table.origin[1];
    paneAt.value = table.into[1] * table.origin[1];
    tableBack.value = table.back;
    stoneFront.value = table.front;
    stone.value.fromArray(table.stone);
    pull.value.fromArray(table.up).multiplyScalar(-gravity);
    thrown.value.fromArray(table.thrown);

    pane.value = textures[from];
    stage.crop(paneCrop.value, from);
    stage.show(to);
    under.shade.value = 0.5;
    // A shadow on the table is as flat as the table looks
    under.spread.value.set(0.9, Math.min(table.flat * 1.4, 1));
    stage.before = drawShadow;
    stage.moving = motionScene;
    mesh.visible = true;
    chips.visible = true;
    tabletop.update(0);
    return { duration: built.duration, across: point.x / (width / 2) };
  };

  const tabletop = {
    // The picture at rest, with nothing on its table
    show(index) {
      sweep();
      stage.show(index);
      stage.render();
    },

    resize() {
      sweep();
      stage.resize();
      fit();
      stage.render();
    },

    // Breaks the layer showing picture `from` over picture `to` (indices). Returns how long it takes.
    start(change) {
      sound.hush();
      const { duration, across } = begin(change);
      sound.play(oneOf(['smash1', 'smash2']), { rate: between(0.95, 1.04), pan: across * 0.4 });
      return duration;
    },

    update(seconds) {
      const skipped = seconds - clock > 0.1;
      clock = seconds;
      fall.advance(seconds);
      hear(skipped);
      fall.write(data, seconds, SHUTTER);
      poses.value.needsUpdate = true;
      time.value = seconds;
      stage.render();
    },

    // The glass that landed on the table stays where it lies
    end() {
      chips.visible = false;
      lying = true;
      if (fall.moving()) settle(performance.now(), clock + 2);
      else lieStill();
    },
  };

  // One pane drawn and put away while the page loads, so the shaders are ready for the first press.
  // It breaks over another picture than its own: a shader built while two of its texture nodes hold
  // the same texture gets one shared slot for both, and this one reads the pane's picture and the one
  // underneath apart.
  begin({ from: 0, to: textures.length > 1 ? 1 : 0 });
  tabletop.end();
  sweep();
  return tabletop;
}
