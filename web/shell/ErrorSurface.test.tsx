import { afterEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ErrorSurface from '@/shell/ErrorSurface';
import { errorBus } from '@/platform/error-bus';

afterEach(() => errorBus.clear());

describe('ErrorSurface', () => {
  it('renders reported failures and dismisses them', () => {
    const { container } = render(<ErrorSurface />);
    expect(container.firstChild).toBeNull();

    act(() => {
      errorBus.report(new Error('db locked'), 'Load library', { method: 'getTracks' });
    });
    expect(screen.getByText(/Load library/)).toBeTruthy();
    expect(screen.getByText(/db locked/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Dismiss error'));
    expect(screen.queryByText(/Load library/)).toBeNull();
  });
});
