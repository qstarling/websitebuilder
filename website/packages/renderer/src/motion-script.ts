/**
 * The script that starts `in-view` plays and toggles `click` plays (see `motion.ts`), as the source of a file for
 * hosts to serve. It is a separate file rather than inline, so a site can forbid inline scripts in its Content
 * Security Policy.
 *
 * Pages load it in their head without `defer`, so it marks the document `pb-in-view-ready` before the first paint:
 * marked later, elements already painted in their final state would blink to their first keyframe and fade in
 * again. It is tiny, same-origin and cached forever under its hashed name. If it never loads the document is never
 * marked, so nothing is held hidden, and no button claims a pressed state.
 *
 * - In view: without `IntersectionObserver` it does nothing. It watches the elements once the document is parsed;
 *   each one is marked `pb-in-view` once, the first time a tenth of it is on screen.
 * - Click: once the document is parsed each `button[data-pb-toggle]` gets `aria-pressed="false"`, and one listener
 *   on the document flips it on every activation (mouse, Enter or Space) and marks the button `data-pb-toggled`, so
 *   the way back only plays after a first press. It needs no `IntersectionObserver`.
 */
export const MOTION_SCRIPT = `(function () {
  var observer = null;
  function toggles() {
    document.querySelectorAll('button[data-pb-toggle]:not([aria-pressed])').forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
  }
  document.addEventListener('click', function (e) {
    var b = e.target instanceof Element && e.target.closest('button[data-pb-toggle]');
    if (!b) return;
    b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
    b.setAttribute('data-pb-toggled', '');
  });
  if ('IntersectionObserver' in window) {
    document.documentElement.classList.add('pb-in-view-ready');
    observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('pb-in-view');
        observer.unobserve(entry.target);
      });
    }, { threshold: 0.1 });
  }
  function watch() {
    toggles();
    if (observer) document.querySelectorAll('[data-pb-in-view]').forEach(function (element) { observer.observe(element); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);
  else watch();
})();
`;
