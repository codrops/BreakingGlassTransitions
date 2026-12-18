// Glass breaking: the layer over the current picture is a pane of glass. It's hit at a point that's
// different every time, anywhere on the pane, cracks run out from that point, and the shards fall away
// with their piece of the picture, the small ones near the impact first, the big ones at the edges last.
// The next picture lies underneath.
//
// js/cracks.js works out the shards. Here each one becomes a slab of glass (a front, a back and its
// broken sides) in one mesh, and the shaders move and light it: where a shard is at a given time follows
// from the numbers it carries (when it lets go, its push, its spin), so one uniform, the time, drives it.
// The chips the blow throws off are a second mesh, drawn as light only.
//
// Space is the stage's: CSS px from the viewport's centre, y up, z towards the viewer. Times in seconds.

import * as THREE from './three.webgpu.js';
import {
  Fn,
  attribute,
  cameraPosition,
  cross,
  dot,
  exp,
  float,
  floor,
  fract,
  fwidth,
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
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from './three.tsl.js';
import { crackPattern, reaches, smooth } from './cracks.js';
import { seeded } from './random.js';
import { GREEN, KEY, LAMP, SHADOW, chipLight, constant, crackArrives, reflects, room, spin, wander } from './room.js';
import { CLINKS, FLOOR, between, createSound, oneOf } from './sound.js';
import { SHUTTER } from './stage.js';

// The height in metres the viewport stands for: with it, things fall as fast as they would on a pane
// that size
const PANE_HEIGHT = 1.5;
// As shares of the viewport's height: the glass's thickness, how far behind its surface the picture
// sits (what refraction shifts it by as a shard turns), and the gap between the pane and the picture
// underneath (what its shadow shows)
const THICKNESS = 0.0042;
const DEPTH = 0.035;
const GAP = 0.008;
// The chips the blow throws off
const CHIPS = 280;
// How many shards are heard landing one by one
const HEARD = 10;

// The two meshes' numbers. Every vertex carries its shard's (or chip's) motion, and a shard's vertex the
// edge its triangle ends on.
function build({ shards, far, unit }, { impact, width, height, distance, rand }) {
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
    'aVelocity', // its push x, y, z; how long its spin takes to start
    'aSpin', // the axis it spins around; how fast
    'aTilt', // how it tips as it cracks (axis × angle); a chip's size (nothing on a shard); a random number
    'aEdge', // the edge's outward direction x, y; the way to it (1 at the centre, 0 on it; across a side, 0 front to 1 back); the centre's distance from it
    'aCrack', // the crack's speed; its delay; 1 for a crack, 0 for the pane's border; the part (0 front, 1 back, 2 side)
  ]);
  // A chip's aCentre has no crack time, its aTilt no tip, and its aEdge holds only how far behind the
  // others the vertex trails (x)
  const chips = buffers(CHIPS * 3, ['aCentre', 'aVelocity', 'aSpin', 'aTilt', 'aEdge']);

  let at = 0;
  const put = (data, x, y, z, body, edge, crack) => {
    data.position.set([x, y, z], at * 3);
    data.aCentre.set(body.centre, at * 4);
    data.aVelocity.set(body.velocity, at * 4);
    data.aSpin.set(body.spin, at * 4);
    data.aTilt.set(body.tilt, at * 4);
    data.aEdge.set(edge, at * 4);
    data.aCrack?.set(crack, at * 4);
    at++;
  };

  // When something is out of sight: below the viewport, or past the camera
  let duration = 0;
  const leaves = (y, radius, [, vy, vz], release) => {
    let time = 0;
    for (; time < 4; time += 1 / 60) {
      const z = vz * time;
      if (z > distance * 0.9) break;
      const top = y + vy * time - 0.5 * gravity * time * time + radius;
      if ((top * distance) / (distance - z) < -height / 2) break;
    }
    duration = Math.max(duration, release + time);
    return release + time;
  };
  // For the sound: when each shard goes out of sight at the bottom, where across the viewport (-1 on
  // the left to 1 on the right) and how large it is
  const falls = [];

  for (const shard of shards) {
    const { corners, centre } = shard;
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

    // The blow throws the nearest shards out from the impact and towards the viewer; the far ones just
    // tip forward and drop
    const kick = near * (0.45 + rand() * 0.9) * 560 * unit;
    const velocity = [
      (dx / reach) * kick + (rand() - 0.5) * 60 * unit * (near + 0.15),
      (dy / reach) * kick + (rand() - 0.3) * 70 * unit * (near + 0.1),
      (1050 * near * (0.4 + rand() * 0.9) + 55 + rand() * 90) * unit,
    ];
    // Small shards tumble fast, about any axis; big ones turn over slowly, top towards the viewer
    const rate = (1.1 + 15 * Math.exp(-size / (58 * unit))) * (0.6 + rand() * 0.8);
    const around = rand() * Math.PI * 2;
    const axis = new THREE.Vector3(Math.cos(around), Math.sin(around), (rand() - 0.5) * 0.7);
    axis.lerp(new THREE.Vector3(1, (rand() - 0.5) * 0.8, (rand() - 0.5) * 0.4), big * 0.7).normalize();
    // As it cracks, each shard tips a little, by a degree or two near the impact: what breaks the
    // picture up along the cracks. A long shard tips less, so its ends stay put and no gap opens.
    const tip = Math.min((0.012 + 0.03 * near) * (0.5 + rand()), (1.2 * unit) / radius);
    const tipAround = rand() * Math.PI * 2;

    const body = {
      centre: [centre.x, centre.y, cracked, release],
      velocity: [...velocity, 0.012 + 0.13 * big],
      spin: [axis.x, axis.y, axis.z, rate],
      tilt: [Math.cos(tipAround) * tip, Math.sin(tipAround) * tip, 0, rand()],
    };
    const gone = leaves(centre.y, radius, velocity, release);
    falls.push({ at: gone, across: (centre.x + velocity[0] * (gone - release)) / (width / 2), size: size / unit });

    corners.forEach((p, i) => {
      const q = corners[(i + 1) % corners.length];
      const span = Math.hypot(q.x - p.x, q.y - p.y) || 1;
      // The outline runs anticlockwise, so this points out of the shard
      const out = [(q.y - p.y) / span, -(q.x - p.x) / span];
      const inset = Math.max((p.x - centre.x) * out[0] + (p.y - centre.y) * out[1], 0.01);
      const edge = (way) => [out[0], out[1], way, inset];
      const crack = (part) => [p.edge.speed, p.edge.delay, p.edge.crack, part];
      // The front and the back, as fans around the centre
      put(pane, centre.x, centre.y, 0, body, edge(1), crack(0));
      put(pane, p.x, p.y, 0, body, edge(0), crack(0));
      put(pane, q.x, q.y, 0, body, edge(0), crack(0));
      put(pane, centre.x, centre.y, -thick, body, edge(1), crack(1));
      put(pane, q.x, q.y, -thick, body, edge(0), crack(1));
      put(pane, p.x, p.y, -thick, body, edge(0), crack(1));
      // The broken side under this edge
      put(pane, p.x, p.y, 0, body, edge(0), crack(2));
      put(pane, p.x, p.y, -thick, body, edge(1), crack(2));
      put(pane, q.x, q.y, -thick, body, edge(1), crack(2));
      put(pane, p.x, p.y, 0, body, edge(0), crack(2));
      put(pane, q.x, q.y, -thick, body, edge(1), crack(2));
      put(pane, q.x, q.y, 0, body, edge(0), crack(2));
    });
  }

  // The chips: tiny triangles of glass. Most are thrown from the impact point in the first moments;
  // the rest come off the cracks around it a little later, as the shards there work loose. One corner
  // of each trails behind the other two by the time the shutter is open, which draws a fast chip as
  // the streak a camera would see.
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
    const velocity = [
      Math.cos(way) * speed,
      Math.sin(way) * speed + rand() * 260 * unit * force,
      (150 + rand() * 1500) * unit * force,
    ];
    const axis = new THREE.Vector3(rand() - 0.5, rand() - 0.5, (rand() - 0.5) * 0.6).normalize();
    // Mostly dust, a few larger
    const radius = (0.5 + rand() ** 3 * 2.4) * unit;
    const body = {
      centre: [centre.x, centre.y, 0, release],
      velocity: [...velocity, 0.004],
      spin: [axis.x, axis.y, axis.z, 16 + rand() * 36],
      tilt: [0, 0, radius, rand()],
    };
    const turn = rand() * Math.PI * 2;
    for (let j = 0; j < 3; j++) {
      const angle = turn + (j / 3) * Math.PI * 2 + (rand() - 0.5) * 0.9;
      const reach = radius * (0.6 + rand() * 0.8);
      put(chips, centre.x + Math.cos(angle) * reach, centre.y + Math.sin(angle) * reach, 0, body, [j === 2 ? 1 : 0, 0, 0, 0]);
    }
    leaves(centre.y, radius, velocity, release);
  }

  const geometry = (data) => {
    const made = new THREE.BufferGeometry();
    made.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
    for (const name of Object.keys(data).slice(1)) made.setAttribute(name, new THREE.BufferAttribute(data[name], 4));
    return made;
  };
  return { pane: geometry(pane), chips: geometry(chips), duration: duration + 0.03, falls };
}

export default function createGlass(stage) {
  const { view, textures } = stage;

  const time = uniform(0);
  const impact = uniform(new THREE.Vector2());
  const far = uniform(1); // from the impact to the pane's far corner
  const unit = uniform(1); // 1 on a viewport 900px tall
  const gravity = uniform(1);
  const thick = uniform(1);
  const depth = uniform(1);
  const gap = uniform(1);
  // The picture on the glass
  const pane = texture(textures[0]);
  const paneCrop = uniform(new THREE.Vector2(1, 1));

  const aCentre = attribute('aCentre', 'vec4');
  const aVelocity = attribute('aVelocity', 'vec4');
  const aSpin = attribute('aSpin', 'vec4');
  const aTilt = attribute('aTilt', 'vec4');
  const aEdge = attribute('aEdge', 'vec4');
  const aCrack = attribute('aCrack', 'vec4');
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
  const vMotion = varyingProperty('vec3', 'vMotion');
  const vStreak = varyingProperty('float', 'vStreak');

  // Where a vertex is at a time. Until the crack reaches its shard nothing is added to its place on the
  // pane, so the unbroken pane is exactly the flat picture.
  const rest = attribute('position', 'vec3');
  const centre = vec3(aCentre.xy, thick.mul(-0.5));
  const body = (now) => {
    const since = max(now.sub(letsGoAt), 0).toVar();
    // The spin eases in over `onset`, so a big shard starts to turn slowly
    const onset = aVelocity.w;
    const angle = aSpin.w.mul(since.sub(onset.mul(exp(since.div(onset).negate()).oneMinus()))).toVar();
    const tilt = vec3(aTilt.xy, 0).mul(smoothstep(cracksAt, cracksAt.add(0.014), now)).toVar();
    const turn = (v) => spin(v.add(cross(tilt, v)), aSpin.xyz, angle);
    const local = rest.sub(centre).toVar();
    const fall = vec3(0, gravity.mul(since).mul(since).mul(-0.5), 0);
    const point = rest.add(turn(local).sub(local)).add(aVelocity.xyz.mul(since)).add(fall).toVar();
    return { point, turn, angle, tilt, since };
  };
  // A point's place on screen, and how much nearer than the pane it looks
  const nearness = (point) => view.distance.div(max(view.distance.sub(point.z), view.distance.mul(0.05)));
  const onScreen = (point) => point.xy.mul(nearness(point));
  // The back and the sides are folded away until the shard lets go
  const folded = part.greaterThan(0.5).and(time.lessThan(letsGoAt));

  // A picture's uv for a point of the viewport
  const cover = (point, crop) => point.div(view.size).mul(crop).add(0.5);
  // The way a line of sight runs sideways inside the glass, per px of depth, for an eye in front of it
  const sight = (eye) => {
    const into = refract(vec3(eye.xy, eye.z.abs()).negate(), vec3(0, 0, 1), float(1 / 1.5));
    return into.xy.div(into.z.abs());
  };

  const material = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  material.positionNode = Fn(() => {
    const { point, turn, angle, tilt } = body(time);
    point.assign(select(folded, centre, point));
    const normal = select(
      part.lessThan(0.5),
      vec3(0, 0, 1),
      select(part.lessThan(1.5), vec3(0, 0, -1), vec3(aEdge.xy, 0)),
    );
    vRest.assign(rest.xy);
    vPoint.assign(point);
    vNormal.assign(turn(normal));
    vFace.assign(turn(vec3(0, 0, 1)));
    vEdge.assign(turn(vec3(aEdge.xy, 0)));
    const toEye = spin(cameraPosition.sub(point), aSpin.xyz, angle.negate()).toVar();
    vEye.assign(toEye.sub(cross(tilt, toEye)));
    return point;
  })();
  material.colorNode = Fn(() => {
    const isBack = part.greaterThan(0.5).and(part.lessThan(1.5));
    const isSide = part.greaterThan(1.5);
    // 0 → 1 as the shard cracks, and as it lets go
    const cracked = smoothstep(cracksAt, cracksAt.add(0.02), time);
    const loose = smoothstep(letsGoAt, letsGoAt.add(0.06), time);

    const toEye = normalize(cameraPosition.sub(vPoint)).toVar();
    const normal = normalize(vNormal).toVar();
    normal.assign(select(dot(normal, toEye).lessThan(0), normal.negate(), normal));
    const facing = max(dot(normal, toEye), 0);
    const mirrored = reflect(toEye.negate(), normal);
    const green = vec3(...GREEN);

    // The picture sits a little behind the glass's surface, so it shifts as the shard turns, by as much
    // as glass bends the line of sight. Measured against the unbroken pane, where there's no shift. From
    // behind, the picture is right there.
    const through = sight(normalize(vEye)).toVar();
    const shift = through.sub(sight(normalize(cameraPosition.sub(vec3(vRest, 0))))).mul(depth);
    const picture = pane.sample(cover(vRest.add(shift.mul(select(isBack, 0, 1))), paneCrop)).rgb;
    const dim = pane.sample(cover(vRest, paneCrop)).level(5).rgb;

    // The face: the picture through faintly green glass, lighter or darker as the shard turns to the
    // lamp or away from it, and the room's reflection over it
    const lamp = max(dot(normal, constant(LAMP)), 0).div(LAMP.z).mul(0.4).add(0.6);
    const tinted = picture
      .mul(mix(vec3(1), vec3(0.955, 1, 0.972), cracked))
      .mul(mix(1, lamp, cracked))
      .mul(select(isBack, 0.8, 1))
      .toVar();
    const shine = reflects(0.04, facing).mul(cracked);
    const reflection = room(mirrored).mul(shine);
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
    // broken side instead of reaching the picture: the band of rough, lit green that gives glass its
    // thickness. It widens as the shard turns and is gone face on.
    const leaves = dot(through, aEdge.xy).mul(thick);
    const inner = smoothstep(fromEdge.sub(soft), fromEdge.add(soft), leaves).mul(loose).mul(select(isBack, 0, 1));
    const deep = fromEdge.div(max(leaves, 0.001)).clamp(0, 1);
    const uneven = along.add(aTilt.w.mul(900));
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
      .add(room(reflect(toEye.negate(), corner)).mul(reflects(0.07, max(dot(corner, toEye), 0))).mul(mix(0.1, 1.2, chipped)));
    face.assign(mix(face, mix(hairline, rim, loose), band));

    // The broken side seen from outside: the deep green of glass seen through its length, tinted by the
    // picture and lighter at its two rims. A break is rough, with patches as smooth as a mirror that
    // lean every way, so along it the room's lights come and go as sparkles.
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
      .add(room(reflect(toEye.negate(), rough)).mul(reflects(0.05, max(dot(rough, toEye), 0))).mul(mix(0.12, 1, smoothPatch)))
      .add(green.mul(pow(lit, 2).mul(0.25)).mul(mix(0.3, 1, smoothPatch)));

    return vec4(select(isSide, side, face), 1);
  })();

  // The same shards again, flat and white, drawn into the stage's shadow. Where two overlap, the
  // darker one counts.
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
    // Flat on the picture underneath, where the light throws it; fainter the higher the shard is.
    // Only the fronts cast it.
    const { point } = body(time);
    const lift = max(point.z, 0).add(gap);
    vShade.assign(lift.div(unit.mul(250)).add(1).pow(2).reciprocal());
    return select(part.greaterThan(0.5), vec3(centre.xy, 0), vec3(point.xy.add(vec2(SHADOW.x, SHADOW.y).mul(lift)), 0));
  })();
  shadowMaterial.colorNode = vec4(vec3(vShade), 1);

  // And once more for the stage's camera: how each shard moves on screen while the shutter is open,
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

  // The chips: glass too small to show anything through it, so only the light it mirrors is drawn,
  // added to what's behind. A chip glints whenever it turns roughly towards a light.
  const chipMaterial = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  chipMaterial.positionNode = Fn(() => {
    // The corner that trails is where the chip was when the shutter opened
    const { point, turn, since } = body(time.sub(aEdge.x.mul(SHUTTER)));
    vPoint.assign(point);
    vNormal.assign(turn(vec3(0, 0, 1)));
    // A streak is as bright as its chip, spread over its length
    const speed = length(aVelocity.xy.add(vec2(0, gravity.mul(since).negate()))).mul(nearness(point));
    vStreak.assign(aTilt.z.mul(2).div(aTilt.z.mul(2).add(speed.mul(SHUTTER))));
    return select(time.lessThan(letsGoAt), centre, point);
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

  const sound = createSound({
    smash1: 'audio/pane-smash-1.mp3',
    smash2: 'audio/pane-smash-2.mp3',
    landing: 'audio/shards-landing.mp3',
    clinks: 'audio/glass-on-glass.mp3',
  });

  // The sound of a break hit `across` the viewport (-1 on the left to 1 on the right): the pane
  // smashing, then its shards reaching the floor
  const score = (falls, across) => {
    sound.hush();
    sound.play(oneOf(['smash1', 'smash2']), { rate: between(0.95, 1.04), pan: across * 0.4 });

    // The glass comes down in `HEARD` equal shares, by area, and the largest shard of each share is
    // heard landing, the larger the lower and the louder: the landings are as dense as the fall
    const inOrder = [...falls].sort((a, b) => a.at - b.at);
    const all = inOrder.reduce((sum, fall) => sum + fall.size ** 2, 0);
    const first = Math.floor(Math.random() * CLINKS.length);
    let down = 0;
    let side = 0;
    let half = null;
    let largest = null;
    let heard = 0;
    for (const fall of inOrder) {
      down += fall.size ** 2;
      side += fall.across * fall.size ** 2;
      if (!half && down >= all / 2) half = fall;
      if (!largest || fall.size > largest.size) largest = fall;
      if (down < ((heard + 1) * all) / HEARD) continue;
      const [from, lasts] = CLINKS[(first + heard) % CLINKS.length];
      const big = smooth(40, 260, largest.size);
      sound.play('clinks', {
        after: largest.at + FLOOR,
        from,
        lasts,
        gain: 0.18 + 0.3 * big,
        rate: between(1.12, 1.25) - 0.35 * big,
        pan: largest.across * 0.8,
      });
      largest = null;
      heard++;
    }
    // And the mass of it once, when half of it is down, on the side most of it falls
    sound.play('landing', { after: half.at + FLOOR, gain: 0.45, rate: between(0.92, 1.05), pan: (side / all) * 0.6 });
  };

  // Breaks the layer showing picture `from` over picture `to` (indices). Returns the break: how long it
  // takes, where it was hit and when its shards go out of sight.
  const begin = ({ from, to }) => {
    const { width, height } = view;
    const rand = seeded(Math.floor(Math.random() * 2 ** 32));
    // Anywhere on the pane, a little in from its border so the web of cracks shows
    const point = { x: (rand() - 0.5) * width * 0.84, y: (rand() - 0.5) * height * 0.8 };
    const pattern = crackPattern({ width, height, impact: point, rand });
    const built = build(pattern, { impact: point, width, height, distance: view.distance.value, rand });

    mesh.geometry.dispose();
    chips.geometry.dispose();
    mesh.geometry = built.pane;
    shadowMesh.geometry = built.pane;
    motionMesh.geometry = built.pane;
    chips.geometry = built.chips;
    impact.value.set(point.x, point.y);
    far.value = pattern.far;
    unit.value = pattern.unit;
    gravity.value = (9.81 / PANE_HEIGHT) * height;
    thick.value = THICKNESS * height;
    depth.value = DEPTH * height;
    gap.value = GAP * height;

    pane.value = textures[from];
    stage.crop(paneCrop.value, from);
    stage.show(to);
    stage.under.shade.value = 0.42;
    stage.before = drawShadow;
    stage.moving = motionScene;
    mesh.visible = true;
    chips.visible = true;
    glass.update(0);
    return { duration: built.duration, falls: built.falls, across: point.x / (width / 2) };
  };

  const glass = {
    // The picture at rest
    show(index) {
      stage.show(index);
      stage.render();
    },

    resize() {
      stage.resize();
      stage.render();
    },

    // Breaks the layer showing picture `from` over picture `to` (indices). Returns how long it takes.
    start(change) {
      const { duration, falls, across } = begin(change);
      score(falls, across);
      return duration;
    },

    update(seconds) {
      time.value = seconds;
      stage.render();
    },

    end() {
      mesh.visible = false;
      chips.visible = false;
      stage.under.shade.value = 0;
      stage.before = null;
      stage.moving = null;
      stage.render();
    },
  };

  // One pane drawn and put away while the page loads, so the shaders are ready for the first press
  begin({ from: 0, to: 0 });
  glass.end();
  return glass;
}
