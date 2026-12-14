import { useEffect } from 'react';
import { useLocation } from 'react-router';

// The last path focus was handled for. null = nothing rendered yet (initial document load,
// where the browser's own behaviour, first Tab reaching the skip link, is right). Comparing
// paths, rather than counting effect runs, keeps React StrictMode's double-invoked effects in
// development from being mistaken for a navigation.
let lastPath: string | null = null;

/**
 * After every in-app navigation, move focus to the new page's <h1> so keyboard and screen-reader
 * users land at the start of the new content instead of on <body>. Used by both the signed-in
 * layout and the sign-in page, so it also covers "sign in -> list" and "session ended -> sign in".
 */
export function useRouteFocus(): void {
  const { pathname } = useLocation();
  useEffect(() => {
    if (lastPath === null || lastPath === pathname) {
      lastPath = pathname;
      return;
    }
    lastPath = pathname;
    const t = requestAnimationFrame(() => {
      const h1 = document.querySelector<HTMLElement>('main h1');
      if (h1) {
        h1.tabIndex = -1;
        h1.focus();
      }
    });
    return () => {
      cancelAnimationFrame(t);
    };
  }, [pathname]);
}
