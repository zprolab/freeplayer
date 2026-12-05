// Regression: the modal lifecycle effect used to depend on [onClose, canClose],
// so any parent re-render tore down and rebuilt the focus trap, which focused
// the close button again — editing a field in EditModal lost the caret mid-type.
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { Modal } from '@/ui/components/Modal';

function Harness() {
  const [renders, setRenders] = useState(0);
  return (
    <div>
      <button type="button" onClick={() => setRenders((n) => n + 1)}>
        rerender {renders}
      </button>
      <Modal title="Edit track" onClose={vi.fn()}>
        <label>
          Title
          <input aria-label="Title" defaultValue="Song" />
        </label>
      </Modal>
    </div>
  );
}

describe('Modal focus trap stability', () => {
  it('keeps focus in the edited field when the parent re-renders', () => {
    const { getByLabelText, getByText } = render(<Harness />);
    const input = getByLabelText('Title') as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.click(getByText(/rerender/));

    expect(document.activeElement).toBe(input);
  });
});
