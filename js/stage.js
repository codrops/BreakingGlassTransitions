// The canvas every transition draws on: three.js on WebGPU, falling back to WebGL 2 by itself (add ?webgl
// to the URL to force it).
//
// The stage draws one picture over the whole viewport, the one underneath. A transition adds the layer
// that breaks on top of it (js/glass.js, js/tempered.js, js/laminated.js, js/tabletop.js), and can cast a
// shadow on the picture underneath through `shadow`. While a transition runs the stage is also its camera:
// what moves fast is smeared along its path, as a shutter would, and what is brighter than white glares a
// little.
//
// Space: CSS px from the viewport's centre, y up, z towards the viewer. The camera sits where a plane at
// z = 0 fills the viewport pixel for pixel.

import * as THREE from './three.webgpu.js';
import {
  Fn,
  If,
  abs,
  dot,
  float,
  fract,
  length,
  max,
  min,
  sRGBTransferOETF,
  screenCoordinate,
  select,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from './three.tsl.js';

// The camera's field of view, top to bottom. Narrow enough that the picture's edges aren't seen at a
// steep angle, wide enough that a shard grows as it flies towards you.
const FOV = 34;

// How long the shutter stays open, in seconds: what moves is smeared over the way it goes in that time
export const SHUTTER = 1 / 100;
// The longest smear, in CSS px, and the size of the squares the viewport is cut into to find out what
// moves near each pixel (a smear reaches half its length to either side, so less than one square)
const SMEAR = 44;
const TILE = 24;
// How many times the picture is read along a smear
const TAPS = 24;
// The glare: how far above white a highlight has to be, and how strong its tight and its wide glow are
const GLARE_FROM = 1.05;
const GLARE = [0.5, 0.3];

// How much of an image a frame of `ratio` (width / height) shows, like object-fit: cover
const cropTo = (crop, ratio, image) => {
  const fit = ratio / (image.width / image.height);
  crop.set(Math.min(fit, 1), Math.min(1 / fit, 1));
};

// Where the shadow is read around each pixel of the picture underneath, in CSS px: two rings of six,
// which with the shadow's own soft pixels make one soft edge
const SHADOW_TAPS = [[0, 0]];
for (let i = 0; i < 6; i++) {
  const angle = (i / 6) * Math.PI * 2;
  SHADOW_TAPS.push([Math.cos(angle) * 5, Math.sin(angle) * 5]);
  SHADOW_TAPS.push([Math.cos(angle + 0.52) * 11, Math.sin(angle + 0.52) * 11]);
}

// A soft blur along one direction: where it reads, in texels, and how much each reading counts
const SOFT = [
  [0, 0.1964826],
  [1.4117647, 0.2969069],
  [3.2941176, 0.0944703],
  [5.1764706, 0.0103814],
];

export async function createStage(canvas, images) {
  const renderer = new THREE.WebGPURenderer({
    canvas,
    forceWebGL: new URLSearchParams(window.location.search).has('webgl'),
  });
  await renderer.init();
  // Everything is drawn in linear light; the stage's last pass turns it into sRGB itself
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, 10);

  // A texture from an image file, decoded at full size. A shard is seen at a steep angle as it tumbles,
  // so anisotropic filtering keeps its picture sharp.
  const anisotropy = Math.min(8, renderer.getMaxAnisotropy());
  const textures = await Promise.all(
    images.map(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const map = new THREE.Texture(image);
      map.colorSpace = THREE.SRGBColorSpace;
      map.anisotropy = anisotropy;
      map.needsUpdate = true;
      renderer.initTexture(map);
      return map;
    }),
  );

  // What the shaders need to know about the viewport, shared with the transitions
  const view = {
    size: uniform(new THREE.Vector2(1, 1)), // CSS px
    distance: uniform(1), // from the camera to the plane at z = 0
    width: 1,
    height: 1,
  };

  // The images the stage draws into on the way to the canvas. They exist before the materials that read
  // them are built: three.js decides how to read a render target's texture when it builds the shader.
  const image = (options) => new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false, ...options });
  const sharp = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
  // The scene, anti-aliased, with highlights brighter than white kept as they are
  const frame = image({ depthBuffer: true, samples: 4 });
  // What a transition's shadow looks like from above: white where it falls, at half the size (it's read
  // blurred)
  const shadow = new THREE.RenderTarget(1, 1, { depthBuffer: false });
  // How each pixel moves: the way it goes on screen while the shutter is open (x, y, in CSS px) and how
  // near it is (1 on the plane at z = 0, more towards the viewer, 0 where nothing was drawn)
  const motion = image({ depthBuffer: true, ...sharp });
  // The longest move in each square of the viewport, then in each square and the eight around it
  const tiles = image(sharp);
  const reach = image();
  // What the smear adds to the frame, and (in alpha) how much of the frame it replaces. It's soft, so
  // one pixel per CSS px is enough.
  const smeared = image();
  // The glare, tight (two images to blur between) and wide (two more)
  const glow = [image(), image(), image(), image()];

  // The picture underneath
  const under = {
    map: texture(textures[0]),
    crop: uniform(new THREE.Vector2(1, 1)),
    // How dark a transition's shadow makes it (0: none)
    shade: uniform(0),
    // How far the shadow's soft edge spreads across and up the viewport (1, 1: as far each way)
    spread: uniform(new THREE.Vector2(1, 1)),
  };
  const shadowMap = texture(shadow.texture);
  // Where a point of a plane (uv, which runs up the viewport) is in an image the renderer drew, which
  // runs down
  const drawn = (at) => vec2(at.x, at.y.oneMinus());
  const material = new THREE.MeshBasicNodeMaterial({ depthTest: false, depthWrite: false });
  material.colorNode = Fn(() => {
    const picture = under.map.sample(uv().sub(0.5).mul(under.crop).add(0.5));
    const dark = float(0).toVar();
    for (const [x, y] of SHADOW_TAPS) dark.addAssign(shadowMap.sample(drawn(uv().add(vec2(x, y).mul(under.spread).div(view.size)))).r);
    return vec4(picture.rgb.mul(dark.div(SHADOW_TAPS.length).mul(under.shade).oneMinus()), 1);
  })();
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
  plane.renderOrder = -1;
  scene.add(plane);

  // One step from image to image: a quad over the whole target, coloured by `colour`
  const step = (colour) => {
    const quadMaterial = new THREE.NodeMaterial();
    quadMaterial.fragmentNode = Fn(colour)();
    quadMaterial.blending = THREE.NoBlending;
    quadMaterial.depthTest = false;
    quadMaterial.depthWrite = false;
    return new THREE.QuadMesh(quadMaterial);
  };
  const read = (target, at) => texture(target.texture).sample(at).level(0);
  const draw = (quad, target) => {
    renderer.setRenderTarget(target);
    quad.render(renderer);
  };
  const toScreen = (colour) => vec4(sRGBTransferOETF(colour.clamp(0, 1)), 1);

  // The scene as it is
  const plain = step(() => toScreen(read(frame, uv()).rgb));

  // The longest move in a square: 36 readings spread over it
  const tile = uniform(new THREE.Vector2(1, 1)); // a square's share of the viewport
  const longest = (target, offsets) => () => {
    const best = vec2(0).toVar();
    const far = float(0).toVar();
    for (const [x, y] of offsets) {
      const move = read(target, uv().add(vec2(x, y).mul(tile))).xy;
      const moved = dot(move, move);
      best.assign(select(moved.greaterThan(far), move, best));
      far.assign(max(moved, far));
    }
    // No smear is longer than SMEAR
    const size = max(length(best), 0.0001);
    return vec4(best.mul(min(size, SMEAR).div(size)), 0, 1);
  };
  const within = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) within.push([(i + 0.5) / 6 - 0.5, (j + 0.5) / 6 - 0.5]);
  const around = [];
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) around.push([i, j]);
  const toTiles = step(longest(motion, within));
  const toReach = step(longest(tiles, around));

  // The smear. Each pixel looks along the longest move near it and averages what passes over it while
  // the shutter is open: what lies along that line and moves far enough to get here (and isn't behind
  // this pixel), or, when this pixel itself is on something moving, what it uncovers behind it. Where
  // it reads along the line changes from pixel to pixel and from frame to frame, which leaves a fine
  // grain instead of steps.
  const grain = uniform(0);
  const noise = (at) => {
    const mixed = fract(vec3(at.x, at.y, at.x).mul(0.1031)).toVar();
    mixed.addAssign(dot(mixed, vec3(mixed.y, mixed.z, mixed.x).add(33.33)));
    return fract(mixed.x.add(mixed.y).mul(mixed.z).add(grain));
  };
  const toSmeared = step(() => {
    const here = uv();
    const result = vec4(0).toVar();
    // A quad's uv runs down the screen, and a move's y runs up it
    const smear = read(reach, here).xy.mul(vec2(1, -1));
    const far = length(smear);
    // A smear shorter than a pixel isn't seen
    If(far.greaterThan(0.75), () => {
      const own = read(motion, here);
      const ownFar = length(own.xy);
      const jitter = noise(screenCoordinate.xy).sub(0.5);
      for (let i = 0; i < TAPS; i++) {
        const along = jitter.add(i + 0.5).div(TAPS).sub(0.5);
        const there = here.add(smear.mul(along).div(view.size));
        const other = read(motion, there);
        const away = abs(along).mul(far);
        const nearer = smoothstep(-0.03, -0.01, other.z.sub(own.z));
        const passes = nearer.mul(smoothstep(0, 1.5, length(other.xy).mul(0.5).add(1).sub(away)));
        const uncovers = nearer.oneMinus().mul(smoothstep(0, 1.5, ownFar.mul(0.5).add(1).sub(away)));
        const counts = max(passes, uncovers);
        result.addAssign(vec4(read(frame, there).rgb.mul(counts), counts));
      }
      result.divAssign(TAPS);
    });
    return result;
  });
  // The frame with its smear, at a point
  const film = (at) => {
    const added = read(smeared, at);
    return read(frame, at).rgb.mul(added.a.oneMinus()).add(added.rgb);
  };

  // The glare: what is brighter than white, blurred twice, a tight glow and a wide one
  const texel = [uniform(new THREE.Vector2(1, 1)), uniform(new THREE.Vector2(1, 1))]; // a pixel of each glow
  const soft = (source, direction, size) => () => {
    const sum = read(source, uv()).rgb.mul(SOFT[0][1]).toVar();
    for (const [offset, weight] of SOFT.slice(1)) {
      const by = vec2(direction[0] * offset, direction[1] * offset).mul(size);
      sum.addAssign(read(source, uv().add(by)).rgb.add(read(source, uv().sub(by)).rgb).mul(weight));
    }
    return vec4(sum, 1);
  };
  const quarter = [
    [-0.25, -0.25],
    [0.25, -0.25],
    [-0.25, 0.25],
    [0.25, 0.25],
  ];
  const toBright = step(() => {
    const sum = vec3(0).toVar();
    for (const [x, y] of quarter) {
      sum.addAssign(film(uv().add(vec2(x, y).mul(texel[0]))).sub(GLARE_FROM).clamp(0, 6));
    }
    return vec4(sum.div(4), 1);
  });
  const toWide = step(() => {
    const sum = vec3(0).toVar();
    for (const [x, y] of quarter) sum.addAssign(read(glow[0], uv().add(vec2(x, y).mul(texel[1]))).rgb);
    return vec4(sum.div(4), 1);
  });
  const glare = [
    [toBright, glow[0]],
    [step(soft(glow[0], [1, 0], texel[0])), glow[1]],
    [step(soft(glow[1], [0, 1], texel[0])), glow[0]],
    [toWide, glow[2]],
    [step(soft(glow[2], [1, 0], texel[1])), glow[3]],
    [step(soft(glow[3], [0, 1], texel[1])), glow[2]],
  ];

  // The scene through the camera: smeared, with its glare
  const filmed = step(() =>
    toScreen(
      film(uv())
        .add(read(glow[0], uv()).rgb.mul(GLARE[0]))
        .add(read(glow[2], uv()).rgb.mul(GLARE[1])),
    ),
  );

  const stage = {
    renderer,
    scene,
    camera,
    view,
    textures,
    under,
    // The scene as it was last drawn, before the camera's smear and glare
    frame,
    shadow,
    // Called before each frame, for a transition's own pass (drawing into `shadow`)
    before: null,
    // A scene of what moves, whose materials write how (see `motion` above). While a transition sets
    // it, the frame goes through the camera.
    moving: null,

    // Which picture lies underneath
    show(index) {
      under.map.value = textures[index];
      cropTo(under.crop.value, view.width / view.height, textures[index].image);
    },

    // The crop of any picture for a layer as large as the viewport
    crop(crop, index) {
      cropTo(crop, view.width / view.height, textures[index].image);
    },

    // For a layer as large as the viewport: its uv in an image the renderer drew
    drawn,

    render() {
      stage.before?.();
      renderer.setRenderTarget(frame);
      renderer.render(scene, camera);
      if (stage.moving) {
        grain.value = (grain.value + 0.618034) % 1;
        renderer.setRenderTarget(motion);
        renderer.render(stage.moving, camera);
        draw(toTiles, tiles);
        draw(toReach, reach);
        draw(toSmeared, smeared);
        for (const [quad, target] of glare) draw(quad, target);
        draw(filmed, null);
      } else {
        draw(plain, null);
      }
    },

    resize() {
      const width = window.innerWidth;
      const height = window.innerHeight;
      view.width = width;
      view.height = height;
      view.size.value.set(width, height);
      const distance = height / 2 / Math.tan(THREE.MathUtils.degToRad(FOV / 2));
      view.distance.value = distance;
      const ratio = Math.min(window.devicePixelRatio, 2);
      renderer.setPixelRatio(ratio);
      renderer.setSize(width, height, false);

      const size = (target, by) => target.setSize(Math.ceil(width * by), Math.ceil(height * by));
      size(frame, ratio);
      size(smeared, 1);
      size(motion, 1);
      size(shadow, 1 / 2);
      size(tiles, 1 / TILE);
      size(reach, 1 / TILE);
      size(glow[0], 1 / 2);
      size(glow[1], 1 / 2);
      size(glow[2], 1 / 8);
      size(glow[3], 1 / 8);
      tile.value.set(1 / tiles.width, 1 / tiles.height);
      texel[0].value.set(1 / glow[0].width, 1 / glow[0].height);
      texel[1].value.set(1 / glow[2].width, 1 / glow[2].height);

      camera.aspect = width / height;
      camera.near = distance * 0.02;
      camera.far = distance * 4;
      camera.position.z = distance;
      camera.updateProjectionMatrix();
      plane.scale.set(width, height, 1);
      cropTo(under.crop.value, width / height, under.map.value.image);
    },
  };

  stage.resize();
  return stage;
}
