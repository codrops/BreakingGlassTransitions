import { createGallery } from './gallery.js';

// The effect each page's gallery names in data-transition, loaded only on that page
const effects = {
  glass: () => import('./glass.js'),
  tempered: () => import('./tempered.js'),
  laminated: () => import('./laminated.js'),
  tabletop: () => import('./tabletop.js'),
};

const el = document.querySelector('[data-gallery]');
const images = [...el.querySelectorAll('.gallery__img')];

// The stage and the page's effect on it; nothing without WebGPU or WebGL 2, or with reduced motion, and
// the pictures cross-fade. Nothing of the effect is loaded with reduced motion.
async function createEffect() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
  try {
    const [{ createStage }, { default: create }] = await Promise.all([
      import('./stage.js'),
      effects[el.dataset.transition](),
    ]);
    const stage = await createStage(
      el.querySelector('.gallery__canvas'),
      images.map((image) => image.currentSrc || image.src),
    );
    return create(stage);
  } catch (error) {
    console.info('The gallery runs without its effect:', error);
    return null;
  }
}

const [effect] = await Promise.all([createEffect(), ...images.map((image) => image.decode().catch(() => {}))]);
createGallery(el, effect);
document.body.classList.remove('loading');
