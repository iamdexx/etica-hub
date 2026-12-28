/**
 * Run `fn` on a fixed interval, but skip ticks while the tab is hidden.
 *
 * Background tabs left open on the homepage, swap, pools, status or Labs
 * pages otherwise keep calling our API routes and re-rendering server pages
 * (`router.refresh()`) around the clock. Those calls are real Vercel
 * Function invocations even though nobody is looking at the page.
 *
 * When the tab becomes visible again the callback runs once immediately, so
 * the user never sees data older than one poll interval after returning.
 *
 * Returns a cleanup function for `useEffect`.
 */
export function pollWhileVisible(fn: () => void, intervalMs: number): () => void {
  const tick = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    fn();
  };
  const timer = setInterval(tick, intervalMs);
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') fn();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  return () => {
    clearInterval(timer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}
