// The loading screen in index.html, lifted once the page is whole: the first
// frame of the trackball drawn and the fonts in. A device with no WebGL draws
// no frame, so Trackball says so too; and whatever happens it lifts after
// LIMIT, so it can never be what stops the app being used.

const LIMIT = 6000;   // ms

let drawn;
const firstFrame = new Promise((r) => { drawn = r; });

/** Trackball: the first frame is on screen (or there will be none). */
export const frameDrawn = () => drawn();

export function boot() {
  const el = document.getElementById("boot");
  if (!el) return;
  const fonts = document.fonts?.ready ?? Promise.resolve();
  const limit = new Promise((r) => setTimeout(r, LIMIT));
  Promise.race([Promise.all([firstFrame, fonts]), limit]).then(() => {
    // One more frame, so what is under it has been painted, not just drawn.
    requestAnimationFrame(() => {
      el.classList.add("is-done");
      setTimeout(() => el.remove(), 400);
    });
  });
}
