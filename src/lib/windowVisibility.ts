/** The parts of the page this needs, so tests can hand in a stand-in. */
type VisibilityDocument = FrontDocument & {
  defaultView: FrontWindow | null;
  documentElement: Pick<HTMLElement, 'toggleAttribute'>;
};

// All live charts share the same three listeners, regardless of how many machines are on screen.
const changes = new Set<(front: boolean) => void>();

export function onWindowActivity(change: (front: boolean) => void) {
  changes.add(change);
  return () => { changes.delete(change); };
}

/** Visibility alone doesn't change when another app takes focus on a second display. */
export function trackWindowVisibility(page: VisibilityDocument = document): () => void {
  let front: boolean | undefined;
  const update = () => {
    const next = isWindowInFront(page);
    page.documentElement.toggleAttribute('data-window-hidden', page.visibilityState === 'hidden');
    if (front === next) return;
    front = next;
    page.documentElement.toggleAttribute('data-window-inactive', !front);
    changes.forEach((change) => change(next));
  };
  update();
  page.addEventListener('visibilitychange', update);
  page.defaultView?.addEventListener('focus', update);
  page.defaultView?.addEventListener('blur', update);
  return () => {
    page.removeEventListener('visibilitychange', update);
    page.defaultView?.removeEventListener('focus', update);
    page.defaultView?.removeEventListener('blur', update);
  };
}

type FrontDocument = Pick<Document, 'visibilityState' | 'hasFocus' | 'addEventListener' | 'removeEventListener'>;
type FrontWindow = Pick<Window, 'addEventListener' | 'removeEventListener'>;

/** Whether Arbor's window is showing and has focus, so whoever is at the Mac is looking at it. */
export const isWindowInFront = (page: Pick<Document, 'visibilityState' | 'hasFocus'>) => page.visibilityState === 'visible' && page.hasFocus();

/**
 * Runs `run` now if the window is in front, and again each time it comes to the front, until the returned cleanup.
 * Closing the window on a Mac only hides it, so a page left open in it keeps running while nobody sees it.
 */
export function whenWindowInFront(run: () => void, page: FrontDocument = document, win: FrontWindow = window): () => void {
  const check = () => {
    if (isWindowInFront(page)) run();
  };
  check();
  page.addEventListener('visibilitychange', check);
  win.addEventListener('focus', check);
  return () => {
    page.removeEventListener('visibilitychange', check);
    win.removeEventListener('focus', check);
  };
}

/** UI-only status reads have no background deadline. Don't wake a timer just to skip the read. */
export function frontInterval(run: () => void, ms: number) {
  let timer = isWindowInFront(document) ? window.setInterval(run, ms) : undefined;
  const stop = onWindowActivity((front) => {
    window.clearInterval(timer);
    if (front) {
      run();
      timer = window.setInterval(run, ms);
    }
  });
  return () => {
    stop();
    window.clearInterval(timer);
  };
}
