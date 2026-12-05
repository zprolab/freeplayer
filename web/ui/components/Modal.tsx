import { createElement as h, useEffect, useId } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { IconButton } from '@/ui/components/Button';

// Every element inside the dialog that can receive Tab focus. Kept as the
// standard selector list rather than a query per element type.
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

// Open dialogs, innermost last. Document-level Escape/Tab handling only applies
// to the top entry: a dialog stacked over another must not close the one below.
interface ModalStackEntry {
  dialog: Element | null;
}

const modalStack: ModalStackEntry[] = [];

/**
 * Modal — one dialog shell for the whole app.
 *
 * The app grew three shells around the same look: a 680px three-part dialog, a
 * 680px one-piece variant and a 620px iOS sheet, each with its own overlay and
 * its own z-index. They are one component on one width token now.
 *
 * Existing class names are kept (`.modal-overlay` / `.modal` / `.modal-header`
 * / `.modal-body` / `.modal-footer`), so styles/modal.css still provides the
 * look while screens migrate.
 *
 * Split in two on purpose: `ModalShell` holds the markup and the scrim/Escape
 * wiring with NO hooks, so its structure and interactions are unit-testable
 * without a DOM; `Modal` adds the lifecycle effects every dialog actually
 * needed — document-level Escape, initial focus, a Tab trap, focus restore and
 * a body scroll lock.
 */
export interface ModalShellProps {
  title?: ReactNode;
  children?: ReactNode;
  onClose?: () => void;
  width?: number | string;
  labelledBy?: string;
  closeLabel?: string;
  canClose?: boolean;
  headerExtra?: ReactNode;
  modalId?: string;
}

export function ModalShell({
  title,
  children,
  onClose,
  width,
  labelledBy = 'fp-modal-title',
  closeLabel = 'Close',
  canClose = true,
  headerExtra,
  modalId,
}: ModalShellProps) {
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    // canClose lets a dialog refuse dismissal while an operation is running
    // (the import wizard must not be closed mid-import).
    if (e.key === 'Escape' && canClose) {
      e.stopPropagation();
      onClose?.();
    }
  };

  // Only a press that both starts and ends on the scrim closes the dialog;
  // otherwise a drag that began inside the dialog would dismiss it.
  const onMouseDown = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (e.target === e.currentTarget && canClose) onClose?.();
  };

  return h(
    'div',
    {
      className: 'modal-overlay',
      role: 'presentation',
      onMouseDown,
      onKeyDown,
    },
    h(
      'div',
      {
        className: 'modal',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': title ? labelledBy : undefined,
        style: width ? { width } : undefined,
        // Programmatic focus target for the initial-focus / empty-dialog cases;
        // -1 keeps it out of the Tab order.
        tabIndex: -1,
        // Lets Modal's effects find THIS dialog without passing a ref through a
        // function component (ModalShell forwards nothing; see Modal below).
        'data-modal-id': modalId,
      },
      h(
        'div',
        { className: 'modal-header' },
        h('h2', { className: 'modal-title', id: labelledBy }, title),
        // Optional trailing element in the header (e.g. the import wizard's mode
        // badge). Kept behind a prop so the common case stays two elements.
        headerExtra || null,
        canClose
          ? h(IconButton, { size: 'lg', className: 'modal-close', label: closeLabel, onClick: onClose })
          : null,
      ),
      // Single slot: the caller composes .modal-body / .modal-footer itself,
      // which is what lets a dialog wrap both in a <form> (PlaylistModal's
      // submit-on-Enter depends on that structure).
      children,
    ),
  );
}

/** Elements inside `dialog` that Tab can reach, in DOM order. */
function focusableIn(dialog: Element): HTMLElement[] {
  return [...dialog.querySelectorAll(FOCUSABLE)].filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement && !el.hasAttribute('disabled') && el.getAttribute('tabindex') !== '-1',
  );
}

export interface ModalProps extends ModalShellProps {
  onClose: () => void;
}

export function Modal(props: ModalProps) {
  const { onClose, canClose = true } = props;
  // Unique per dialog instance; ModalShell puts it on the dialog element so the
  // effects below can locate their own node. Passing a ref into ModalShell
  // would make this plain function component need forwardRef (and the tests
  // call ModalShell directly, with no React renderer).
  const modalId = useId();

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const dialog = document.querySelector(`.modal[data-modal-id="${modalId}"]`);
    const previous = document.activeElement;
    const entry: ModalStackEntry = { dialog };
    modalStack.push(entry);

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    // Initial focus: a dialog that focused its own field in a mount effect
    // (EditModal's Title, PlaylistModal's Name) has already run that effect by
    // now — child effects run before this one — so leave that choice alone.
    // Otherwise focus the first focusable element (the close button when there
    // is nothing else), keeping keyboard users inside the dialog.
    if (dialog && !dialog.contains(document.activeElement)) {
      const focusables = focusableIn(dialog);
      (focusables[0] || (dialog as HTMLElement)).focus();
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (modalStack[modalStack.length - 1] !== entry) return;
      if (e.key === 'Escape') {
        // ModalShell handles Escape when focus is inside the dialog (the event
        // is stopped before it reaches document). This document listener is the
        // fallback for when focus is outside it.
        if (canClose) {
          e.stopPropagation();
          onClose?.();
        }
        return;
      }
      if (e.key !== 'Tab' || !dialog) return;
      // Focus trap: wrap at both ends instead of letting Tab escape to the page
      // behind the dialog.
      const focusables = focusableIn(dialog);
      if (focusables.length === 0) {
        e.preventDefault();
        (dialog as HTMLElement).focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const index = modalStack.indexOf(entry);
      if (index !== -1) modalStack.splice(index, 1);
      // Restore scrolling only when the last dialog closes; a dialog opened on
      // top of another keeps the lock.
      if (modalStack.length === 0) document.body.style.overflow = prevOverflow;
      if (previous && typeof (previous as HTMLElement).focus === 'function') (previous as HTMLElement).focus();
    };
  }, [canClose, onClose, modalId]);

  return h(ModalShell, { ...props, modalId });
}
