// libtabs.js — the Library tab strip (#libraryTabs) when it is wider than the screen.
//
// On a phone the six tabs need ~560–660 px of a 358 px strip, and the strip hides its
// scrollbar: Mixes, Manager and Artists sat off-screen with nothing to say the row
// scrolls. The strip now fades at an edge that has more tabs behind it, and the
// active tab is scrolled into view whenever it changes. Tab switching itself stays in
// library.js; this only watches the strip.

function _sync(strip) {
  const max = strip.scrollWidth - strip.clientWidth;
  strip.classList.toggle('fade-right', max > 2 && strip.scrollLeft < max - 2);
  strip.classList.toggle('fade-left', max > 2 && strip.scrollLeft > 2);
}

// Horizontal only: scrollIntoView would also scroll the page.
function _revealActive(strip) {
  const a = strip.querySelector('.sp-tab.active');
  if (!a || !a.offsetParent || strip.scrollWidth <= strip.clientWidth) return;
  const sr = strip.getBoundingClientRect(), ar = a.getBoundingClientRect();
  const pad = 32;
  if (ar.left < sr.left + pad) strip.scrollLeft -= (sr.left + pad) - ar.left;
  else if (ar.right > sr.right - pad) strip.scrollLeft += ar.right - (sr.right - pad);
}

export function init() {
  const strip = document.getElementById('libraryTabs');
  if (!strip) return;
  const sync = () => _sync(strip);
  strip.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  // The page is display:none until opened; the strip's box appears then.
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { _revealActive(strip); sync(); }).observe(strip);
  // The active class moves, and the Spotify tab is shown or hidden (style). Reveal only
  // for a change on a TAB: the strip's own fade classes change on every swipe, and
  // revealing then pulled the active tab back and locked the strip in place.
  new MutationObserver((recs) => { if (recs.some((r) => r.target !== strip)) _revealActive(strip); sync(); })
    .observe(strip, { subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
  sync();
}
