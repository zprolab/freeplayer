import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { useRef, type ReactNode } from 'react';
import {
  isOverlayOpen,
  overlayCount,
  useBlockingOverlay,
  useOverlayGuard,
} from '@/ui/overlay-stack';

function GuardedDialog({ active, onClose, children }: { active: boolean; onClose: () => void; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useOverlayGuard(active, onClose, ref);
  return (
    <div className="confirm-overlay">
      <div ref={ref} className="confirm-dialog" data-testid="dialog">
        {children}
        <button type="button">inside</button>
      </div>
    </div>
  );
}

function BlockingMenu({ active, onClose }: { active: boolean; onClose: () => void }) {
  useBlockingOverlay(active, onClose);
  return <div data-testid="menu" />;
}

describe('overlay-stack', () => {
  it('reports whether any overlay is open', () => {
    expect(isOverlayOpen()).toBe(false);
    const { unmount } = render(<GuardedDialog active onClose={() => {}} />);
    expect(isOverlayOpen()).toBe(true);
    expect(overlayCount()).toBe(1);
    unmount();
    expect(isOverlayOpen()).toBe(false);
  });

  it('closes the top dialog on Escape and marks it aria-modal', () => {
    const onClose = vi.fn();
    const { getByTestId, unmount } = render(<GuardedDialog active onClose={onClose} />);
    const dialog = getByTestId('dialog');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('closes a blocking menu on Escape without trapping focus', () => {
    const onClose = vi.fn();
    const { unmount } = render(<BlockingMenu active onClose={onClose} />);
    expect(isOverlayOpen()).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(isOverlayOpen()).toBe(false);
  });

  it('keeps the scroll lock until the last overlay closes', () => {
    document.body.style.overflow = 'auto';
    const first = render(<GuardedDialog active onClose={() => {}} />);
    const second = render(<GuardedDialog active onClose={() => {}} />);
    expect(document.body.style.overflow).toBe('hidden');
    first.unmount();
    expect(document.body.style.overflow).toBe('hidden');
    second.unmount();
    expect(document.body.style.overflow).toBe('auto');
  });
});
