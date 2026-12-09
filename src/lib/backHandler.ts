import { BackHandler, Platform } from 'react-native';

// One back-button API for native and the installed PWA.
//
// On native this is just BackHandler. On web, React Native's BackHandler does
// nothing: Android's back button / gesture is a browser history.back(), and
// because the app is a single page with one history entry, that closes the
// PWA. So on web we keep one extra "guard" history entry on top of the real
// one. Pressing back pops the guard (firing popstate, the app stays open), we
// run the listeners, and if one handled it we push the guard back.
//
// Listeners run newest first until one returns true. When none does, back
// would leave the app: the first press only calls the exit prompt, and only a
// second press within EXIT_WINDOW_MS really leaves.

type Listener = () => boolean;

export const EXIT_WINDOW_MS = 2000;

const listeners: Listener[] = [];
let exitPrompt: (() => void) | null = null;
let exitWindowUntil = 0;

export function addBackListener(fn: Listener): () => void {
  if (Platform.OS !== 'web') {
    const sub = BackHandler.addEventListener('hardwareBackPress', fn);
    return () => sub.remove();
  }
  installWebGuard();
  listeners.push(fn);
  return () => {
    const i = listeners.lastIndexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

// Called when back would close the app; the next back within EXIT_WINDOW_MS
// closes it.
export function setExitPrompt(fn: (() => void) | null) {
  exitPrompt = fn;
  if (Platform.OS !== 'web') return;
  installWebGuard();
}

// ---- native: double-press to exit -----------------------------------------

if (Platform.OS !== 'web') {
  // Registered first, so it runs last: only when nothing else handled back.
  BackHandler.addEventListener('hardwareBackPress', () => {
    if (Date.now() < exitWindowUntil) return false;
    exitWindowUntil = Date.now() + EXIT_WINDOW_MS;
    exitPrompt?.();
    return true;
  });
}

// ---- web: history guard ---------------------------------------------------

const GUARD_KEY = '__listfulBackGuard';
let installed = false;
let rearmTimer: ReturnType<typeof setTimeout> | null = null;

function isGuarded() {
  return !!window.history.state?.[GUARD_KEY];
}

function arm() {
  if (rearmTimer) {
    clearTimeout(rearmTimer);
    rearmTimer = null;
  }
  if (isGuarded()) return;
  // Keep the router's own state (its entry id) so it sees the guard as the
  // same screen and does nothing when the guard is popped.
  window.history.pushState({ ...window.history.state, [GUARD_KEY]: true }, '');
}

function onPopState() {
  // Going forward onto a guard entry: nothing to do.
  if (isGuarded()) return;

  for (let i = listeners.length - 1; i >= 0; i--) {
    if (listeners[i]()) {
      arm();
      return;
    }
  }

  // Nothing handled it, so this press would have closed the app. Warn, and
  // leave the guard down: a second press within the window really exits (the
  // browser leaves the page, so no popstate). Put it back up afterwards.
  exitWindowUntil = Date.now() + EXIT_WINDOW_MS;
  exitPrompt?.();
  rearmTimer = setTimeout(arm, EXIT_WINDOW_MS);
}

function installWebGuard() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('popstate', onPopState);
  // Chrome skips history entries a page pushed without any user interaction,
  // so arm on the first tap/keypress rather than at load, and re-arm on any
  // later interaction (which also cancels a pending exit: they kept going).
  const onInteract = () => {
    exitWindowUntil = 0;
    arm();
  };
  window.addEventListener('pointerdown', onInteract, true);
  window.addEventListener('keydown', onInteract, true);
}
