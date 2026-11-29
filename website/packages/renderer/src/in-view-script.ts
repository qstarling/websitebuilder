/**
 * The script that starts `in-view` animations (see `animation.ts`), as the source of a file for hosts to serve.
 * It is a separate file rather than inline, so a site can forbid inline scripts in its Content Security Policy.
 *
 * It does nothing without `IntersectionObserver`, and it marks the document `pb-in-view-ready` only once it is
 * watching every element, so an element is never held at its first keyframe with nothing to start it. Each element
 * animates once, the first time a tenth of it is on screen.
 */
export const IN_VIEW_SCRIPT = `(function () {
  if (!('IntersectionObserver' in window)) return;
  var observer = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      entry.target.classList.add('pb-in-view');
      observer.unobserve(entry.target);
    });
  }, { threshold: 0.1 });
  document.querySelectorAll('[data-pb-in-view]').forEach(function (element) { observer.observe(element); });
  document.documentElement.classList.add('pb-in-view-ready');
})();
`;
