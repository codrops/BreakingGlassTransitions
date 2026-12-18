// The sound of a break: recordings of real glass, played in time with what the pane does.
//
// An effect names the recordings it needs (files in audio/) and plays them from its start(), each at its
// own moment of the transition, or as each thing happens. The files are fetched and decoded while the
// page loads. Nothing sounds before the first press of a button or a key: a browser only lets a page
// make sound after one, and the transition every effect runs out of sight while the page loads has to
// stay silent.
//
// The page's switch, a button with data-sound, turns the sound off and on. Off stays off on the other
// pages and on the next visit.

// How loud everything is, and how fast a sound that is cut off fades
const LEVEL = 0.7;
const HUSH = 0.14;
// Where the switch's state is kept between pages
const KEPT = 'breaking-glass-sound';

// How long after going out of sight below the viewport something lands: the floor is just under it
export const FLOOR = 0.05;
// audio/glass-on-glass.mp3 is ten clinks end to end: where each starts and how long it is
export const CLINKS = [
  [0, 0.788],
  [0.788, 0.302],
  [1.09, 0.457],
  [1.547, 0.378],
  [1.925, 0.379],
  [2.304, 0.633],
  [2.937, 0.489],
  [3.426, 0.487],
  [3.913, 0.671],
  [4.584, 0.461],
];
// A number between two others, and one of a list
export const between = (from, to) => from + Math.random() * (to - from);
export const oneOf = (list) => list[Math.floor(Math.random() * list.length)];

// `files` maps a name to a file. Returns the player.
export function createSound(files) {
  const Context = window.AudioContext ?? window.webkitAudioContext;
  const buffers = {};
  // What is sounding or about to: each one's source and the gain it goes through
  const voices = new Set();
  let context = null;
  let mix = null;
  let pressed = false;
  let on = true;

  if (Context) {
    // Decoded without an audio context that could sound, which a page can't have yet
    const decoder = new (window.OfflineAudioContext ?? window.webkitOfflineAudioContext)(1, 1, 44100);
    for (const [name, file] of Object.entries(files)) {
      fetch(file)
        .then((response) => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(`${response.status} ${file}`))))
        .then((data) => decoder.decodeAudioData(data))
        .then((buffer) => {
          buffers[name] = buffer;
        })
        .catch((error) => console.info('A sound is missing:', error));
    }
    for (const type of ['pointerdown', 'keydown']) {
      window.addEventListener(
        type,
        () => {
          pressed = true;
        },
        { capture: true },
      );
    }
  }

  // The audio context, made at the first sound after a press. Everything goes through one gain, low
  // enough that a break's sounds together stay under full level.
  const open = () => {
    if (!context) {
      context = new Context();
      mix = context.createGain();
      mix.gain.value = LEVEL;
      mix.connect(context.destination);
    }
    if (context.state === 'suspended') context.resume();
  };

  // Fades out everything that still sounds or was still to come
  const hush = () => {
    if (!context) return;
    const now = context.currentTime;
    for (const { source, level } of voices) {
      level.gain.cancelScheduledValues(now);
      level.gain.setTargetAtTime(0, now, HUSH / 4);
      source.stop(now + HUSH);
    }
  };

  // The switch says "Sound on" or "Sound off" and is shown once the page can make sound
  const toggle = document.querySelector('[data-sound]');
  if (Context && toggle) {
    try {
      on = localStorage.getItem(KEPT) !== 'off';
    } catch {
      // No storage: the sound starts on
    }
    const tell = () => {
      toggle.setAttribute('aria-checked', on);
      toggle.querySelector('[data-sound-state]').textContent = on ? 'on' : 'off';
    };
    toggle.addEventListener('click', () => {
      on = !on;
      tell();
      if (!on) hush();
      try {
        localStorage.setItem(KEPT, on ? 'on' : 'off');
      } catch {
        // No storage: the choice lasts until the page is left
      }
    });
    tell();
    toggle.hidden = false;
  }

  return {
    // Plays a recording `after` seconds from now: `lasts` seconds of it (to its end by default) from
    // `from` seconds in, `gain` loud, at `rate` times its speed (which also moves its pitch), panned
    // from -1 (left) to 1 (right), faded in over `rise` and out over `fall`.
    play(name, { after = 0, from = 0, lasts, gain = 1, rate = 1, pan = 0, rise = 0, fall = 0.03 } = {}) {
      const buffer = buffers[name];
      if (!on || !pressed || !buffer) return;
      open();
      const start = context.currentTime + 0.01 + after;
      const span = Math.min(lasts ?? Infinity, buffer.duration - from);
      const length = span / rate;
      if (length <= 0) return;

      const source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = rate;
      const level = context.createGain();
      level.gain.setValueAtTime(rise > 0 ? 0 : gain, start);
      if (rise > 0) level.gain.linearRampToValueAtTime(gain, start + Math.min(rise, length));
      level.gain.setValueAtTime(gain, start + Math.max(length - fall, Math.min(rise, length)));
      level.gain.linearRampToValueAtTime(0, start + length);
      const side = context.createStereoPanner();
      side.pan.value = Math.min(Math.max(pan, -1), 1);
      source.connect(level).connect(side).connect(mix);
      source.start(start, from, span);

      const voice = { source, level };
      voices.add(voice);
      source.onended = () => {
        voices.delete(voice);
        side.disconnect();
      };
    },

    // For the start of a new break: what still sounds of the last one fades out
    hush,
  };
}
