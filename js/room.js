// The room a pane of glass stands in, and how glass takes its light: shared by the effects made of
// glass (js/glass.js, js/tempered.js, js/laminated.js, js/tabletop.js).
//
// Directions are in the stage's space: x to the right, y up, z towards the viewer.

import * as THREE from './three.webgpu.js';
import {
  abs,
  cameraPosition,
  cos,
  cross,
  dot,
  float,
  floor,
  fract,
  max,
  min,
  mix,
  normalize,
  pow,
  reflect,
  select,
  sin,
  smoothstep,
  vec3,
} from './three.tsl.js';
import { CRACK_TIME } from './cracks.js';

// The room the glass reflects. A softbox up on the left, a window of small panes on the wall to the
// right, a bright ceiling with tubes, a paler floor and one bare bulb. All of it sits well off to the
// sides: the flat pane, which mirrors the dark wall behind the viewer, reflects none of it, and a piece
// picks it up as it turns.
export const KEY = new THREE.Vector3(-0.62, 0.68, 0.38).normalize();
const KEY_ACROSS = new THREE.Vector3(0, 1, 0).cross(KEY).normalize();
const KEY_UP = KEY.clone().cross(KEY_ACROSS).normalize();
export const WINDOW = new THREE.Vector3(0.9, 0.12, 0.42).normalize();
const BULB = new THREE.Vector3(0.25, 0.78, 0.57).normalize();
// Where the light on the picture itself comes from: a piece turned towards it gets lighter, one turned
// away darker
export const LAMP = new THREE.Vector3(-0.35, 0.5, 0.8).normalize();
// Where the shadows fall, per px of height above the picture
export const SHADOW = new THREE.Vector2(0.3, -0.52);
// The colour light takes on its way through glass
export const GREEN = [0.74, 1, 0.87];

// A direction as a constant of the shader
export const constant = (v) => vec3(v.x, v.y, v.z);

// Turns a vector around an axis
export const spin = (v, axis, angle) => {
  const c = cos(angle);
  return v.mul(c).add(cross(axis, v).mul(sin(angle))).add(axis.mul(dot(axis, v)).mul(c.oneMinus()));
};

// What the glass reflects in a direction: brighter than white where the lights are
const box = (x, half, soft) => smoothstep(half - soft, half + soft, abs(x)).oneMinus();
const bars = (x, pitch) => {
  const across = fract(x.div(pitch));
  return smoothstep(0.05, 0.09, min(across, across.oneMinus()));
};
export const room = (direction) => {
  const towards = dot(direction, constant(KEY));
  const key = box(dot(direction, constant(KEY_ACROSS)).div(max(towards, 0.001)), 0.36, 0.02)
    .mul(box(dot(direction, constant(KEY_UP)).div(max(towards, 0.001)), 0.24, 0.02))
    .mul(smoothstep(0, 0.05, towards))
    .mul(6);
  // The window, as seen on its wall: brighter towards the sky, with a bar between the panes
  const wall = max(direction.x, 0.001);
  const up = direction.y.div(wall);
  const along = direction.z.div(wall);
  const daylight = box(up.sub(0.22), 0.4, 0.008)
    .mul(box(along.sub(0.15), 0.65, 0.008))
    .mul(bars(up.add(0.18), 0.2))
    .mul(bars(along.add(0.5), 0.13))
    .mul(smoothstep(0, 0.05, direction.x))
    .mul(mix(1.8, 5, smoothstep(-0.18, 0.62, up)));
  // The tubes, as seen on the ceiling
  const ceiling = max(direction.y, 0.001);
  const across = direction.x.div(ceiling);
  const tubes = box(fract(across.div(0.7).add(0.3)).sub(0.5).mul(0.7), 0.012, 0.004)
    .mul(box(across, 1.3, 0.02))
    .mul(box(direction.z.div(ceiling).add(0.1), 1.1, 0.02))
    .mul(smoothstep(0, 0.05, direction.y))
    .mul(7);
  const bulb = smoothstep(0.9993, 0.9998, dot(direction, constant(BULB))).mul(60);
  // The ceiling's own glow and the light the floor sends back, both away from straight behind the
  // viewer, where the wall is dark
  const aside = smoothstep(0.5, 0.82, direction.z).oneMinus();
  const walls = smoothstep(0.38, 0.85, direction.y)
    .mul(1.9)
    .add(smoothstep(0.3, 0.8, direction.y.negate()).mul(0.5))
    .add(aside.mul(0.12))
    .add(0.04);
  return vec3(1, 0.96, 0.9)
    .mul(key)
    .add(vec3(0.84, 0.92, 1).mul(daylight))
    .add(tubes)
    .add(bulb)
    .add(walls);
};

// How much glass reflects, by the angle it's seen at: little face on, everything edge on
export const reflects = (base, facing) => {
  const least = float(base);
  return least.add(least.oneMinus().mul(pow(facing.oneMinus(), 5)));
};

// The light a chip of glass at `point`, facing `normal`, sends to the camera: too small to show anything
// through it, it only mirrors, and glints whenever it turns roughly towards the softbox or the window
export const chipLight = (point, normal) => {
  const toEye = normalize(cameraPosition.sub(point)).toVar();
  const facing = normalize(normal).toVar();
  facing.assign(select(dot(facing, toEye).lessThan(0), facing.negate(), facing));
  const mirrored = reflect(toEye.negate(), facing);
  const glint = smoothstep(0.82, 0.98, dot(mirrored, constant(KEY)))
    .mul(2.4)
    .add(smoothstep(0.86, 0.98, dot(mirrored, constant(WINDOW))).mul(1.6));
  return room(mirrored)
    .mul(reflects(0.08, max(dot(facing, toEye), 0)))
    .add(vec3(0.92, 1, 0.96).mul(glint));
};

// When a crack reaches a point `reach` from the impact, in seconds after the blow, on a pane whose far
// corner is `far` from it, for a crack of `speed` and `delay` (js/cracks.js, `reaches`)
export const crackArrives = (reach, far, speed, delay) => float(CRACK_TIME).mul(pow(reach.div(far), 1.3)).div(speed).add(delay);

// A number that wanders between 0 and 1 along x, changing about once per unit: a break in glass is
// uneven like this, never regular
const chance = (n) => fract(sin(n.mul(127.1)).mul(43758.5453));
export const wander = (x) => {
  const t = fract(x);
  return mix(chance(floor(x)), chance(floor(x).add(1)), t.mul(t).mul(t.mul(-2).add(3)));
};
