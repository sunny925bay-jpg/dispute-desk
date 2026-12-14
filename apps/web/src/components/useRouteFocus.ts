import { useEffect } from 'react';
import { useLocation } from 'react-router';

// True until the first route has rendered: on the initial document load the browser's own
// behaviour (first Tab reaches the skip link) is right, so focus is left alone.
let initialDocumentLoad = true;

/**
 * After every in-app navigation, move focus to the new page's <h1> so keyboard and screen-reader
 * users land at the start of the new content instead of on <body>. Used by both the signed-in
 * layout and the sign-in page, so it also covers "sign in -> list" and "session ended -> sign in".
 */
export function useRouteFocus(): void {
  const { pathname } = useLocation();
  useEffect(() => {
    if (initialDocumentLoad) {
      initialDocumentLoad = false;
      return;
    }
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
