/**
 * The script that starts `in-view` animations (see `animation.ts`), as the source of a file for hosts to serve.
 * It is a separate file rather than inline, so a site can forbid inline scripts in its Content Security Policy.
 *
 * Pages load it in their head without `defer`, so it marks the document `pb-in-view-ready` before the first paint:
 * marked later, elements already painted in their final state would blink to their first keyframe and fade in
 * again. It is tiny, same-origin and cached forever under its hashed name. It does nothing without
 * `IntersectionObserver`, and if it never loads the document is never marked, so nothing is held hidden. It watches
 * the elements once the document is parsed; each one animates once, the first time a tenth of it is on screen.
 */
export const IN_VIEW_SCRIPT = `(function () {
  if (!('IntersectionObserver' in window)) return;
  document.documentElement.classList.add('pb-in-view-ready');
  var observer = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      entry.target.classList.add('pb-in-view');
      observer.unobserve(entry.target);
    });
  }, { threshold: 0.1 });
  function watch() {
    document.querySelectorAll('[data-pb-in-view]').forEach(function (element) { observer.observe(element); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);
  else watch();
})();
`;
