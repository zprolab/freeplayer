// One registry for every overlay in the app: real <Modal> dialogs, the
// hand-rolled confirm dialogs in Settings/PluginPage, and transient context
// menus. Two things depend on it:
//
//   * document-level keyboard guards (Escape closes the top overlay; Space must
//     not reach the play/pause shortcut behind an open dialog), and
//   * body scroll locking, which must survive stacked dialogs (the last one to
//     close restores the previous overflow).
//
// Before this, App tracked only its own three dialogs and every hand-rolled
// overlay was invisible to the shortcut guard: Space played music behind an
// open confirm dialog.

import { useEffect, useRef, type RefObject } from 'react';

export interface OverlayEntry {
  dialog: Element | null;
  onClose: () => void;
  canClose: () => boolean;
}

const stack: OverlayEntry[] = [];
let previousOverflow = '';

export function overlayCount(): number {
  return stack.length;
}

export function isOverlayOpen(): boolean {
  return stack.length > 0;
}

export function pushOverlay(entry: OverlayEntry): void {
  if (stack.length === 0 && typeof document !== 'undefined') {
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  stack.push(entry);
}

export function popOverlay(entry: OverlayEntry): void {
  const index = stack.indexOf(entry);
  if (index === -1) return;
  stack.splice(index, 1);
  if (stack.length === 0 && typeof document !== 'undefined') {
    document.body.style.overflow = previousOverflow;
  }
}

export function isTopOverlay(entry: OverlayEntry): boolean {
  return stack[stack.length - 1] === entry;
}

/** Escape that targets the top overlay only; shared by every overlay kind. */
export function handleOverlayKeyDown(event: KeyboardEvent): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  if (event.key === 'Escape' && top.canClose()) {
    event.stopPropagation();
    top.onClose();
    return true;
  }
  return false;
}

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableIn(dialog: Element): HTMLElement[] {
  return [...dialog.querySelectorAll(FOCUSABLE)].filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement && !el.hasAttribute('disabled') && el.getAttribute('tabindex') !== '-1',
  );
}

export interface OverlayGuardOptions {
  /** Escape closes the overlay. */
  closeOnEsc?: boolean;
  /** Add role=dialog/aria-modal and trap Tab inside dialogRef (dialogs only). */
  trapFocus?: boolean;
}

/**
 * Register an overlay for the lifetime of `active`. The hook also provides the
 * behaviour the hand-rolled overlays were missing: Escape, an initial focus,
 * a Tab trap, aria-modal and focus restore.
 */
export function useOverlayGuard(
  active: boolean,
  onClose: () => void,
  dialogRef: RefObject<HTMLElement | null>,
  { closeOnEsc = true, trapFocus = true }: OverlayGuardOptions = {},
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active) return undefined;
    if (typeof document === 'undefined') return undefined;
    const dialog = dialogRef.current;
    const entry: OverlayEntry = {
      dialog,
      onClose: () => onCloseRef.current(),
      canClose: () => true,
    };
    pushOverlay(entry);

    const previous = document.activeElement;
    if (trapFocus && dialog) {
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      const focusables = focusableIn(dialog);
      (focusables[0] ?? dialog).focus();
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isTopOverlay(entry)) return;
      if (closeOnEsc && handleOverlayKeyDown(event)) return;
      if (!trapFocus || !dialog || event.key !== 'Tab') return;
      const focusables = focusableIn(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const current = document.activeElement;
      if (event.shiftKey) {
        if (current === first || !dialog.contains(current)) {
          event.preventDefault();
          last.focus();
        }
      } else if (current === last || !dialog.contains(current)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      popOverlay(entry);
      if (trapFocus && dialog) {
        dialog.removeAttribute('role');
        dialog.removeAttribute('aria-modal');
      }
      if (previous && typeof (previous as HTMLElement).focus === 'function') {
        (previous as HTMLElement).focus();
      }
    };
  }, [active, closeOnEsc, dialogRef, trapFocus]);
}

/**
 * Lightweight guard for transient menus: Escape closes them and they block the
 * global playback shortcuts while open, but they are not modal dialogs.
 */
export function useBlockingOverlay(active: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined;
    const entry: OverlayEntry = {
      dialog: null,
      onClose: () => onCloseRef.current(),
      canClose: () => true,
    };
    pushOverlay(entry);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isTopOverlay(entry)) handleOverlayKeyDown(event);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      popOverlay(entry);
    };
  }, [active]);
}
