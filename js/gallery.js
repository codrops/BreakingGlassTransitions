// The gallery: which picture is current, the two buttons and the arrow keys.
//
// The pictures are <img>s stacked over the whole viewport, and changing picture cross-fades them in CSS.
// That is the gallery without WebGPU or WebGL 2, and with reduced motion. With an effect (js/glass.js,
// js/tempered.js, js/laminated.js, js/tabletop.js), the canvas lies over them and draws the change instead.

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

export function createGallery(el, effect) {
  const images = [...el.querySelectorAll('.gallery__img')];
  const status = el.querySelector('[data-status]');
  let current = Math.max(images.findIndex((image) => image.classList.contains('is-current')), 0);
  // The transition under way: a tween of its clock
  let running = null;

  const show = (index) => {
    images.forEach((image, i) => {
      image.classList.toggle('is-current', i === index);
      image.setAttribute('aria-hidden', i !== index);
    });
  };

  // A press during a transition jumps to its end first
  const finish = () => running?.progress(1);

  const go = (direction) => {
    finish();
    const from = current;
    current = (current + direction + images.length) % images.length;
    show(current);
    status.textContent = images[current].alt;

    const drawn = Boolean(effect) && !reducedMotion.matches;
    if (drawn) {
      const clock = { time: 0 };
      const duration = effect.start({ from, to: current, direction });
      running = gsap.to(clock, {
        time: duration,
        duration,
        ease: 'none',
        onUpdate: () => effect.update(clock.time),
        onComplete: () => {
          running = null;
          effect.end();
        },
      });
    }
    el.classList.toggle('gallery--drawn', drawn);
  };

  el.querySelector('[data-prev]').addEventListener('click', () => go(-1));
  el.querySelector('[data-next]').addEventListener('click', () => go(1));
  window.addEventListener('keydown', (event) => {
    // A key held down counts once: its repeats would break one pane after another
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowRight') go(1);
    if (event.key === 'ArrowLeft') go(-1);
  });

  show(current);
  if (effect) {
    effect.show(current);
    el.classList.toggle('gallery--drawn', !reducedMotion.matches);
    // The layer is as large as the viewport it broke in, so a resize ends the transition
    window.addEventListener('resize', () => {
      finish();
      effect.resize();
    });
  }
}
