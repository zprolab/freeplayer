import { createElement as h, useId, type ChangeEvent } from 'react';

/**
 * ToggleSwitch — the app's on/off control (tray, login item, EQ, visualizer).
 * Wires a real label association while keeping the class names and inner
 * element order the stylesheet depends on.
 */
const SYMBOL_X = h(
  'svg',
  { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 4 },
  h('path', { d: 'M6 6l12 12M18 6L6 18' }),
);

const SYMBOL_O = h(
  'svg',
  { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 4 },
  h('circle', { cx: 12, cy: 12, r: 7 }),
);

export interface ToggleSwitchProps {
  checked: boolean;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  id?: string;
}

export function ToggleSwitch({ checked, onChange, disabled, label, id }: ToggleSwitchProps) {
  const autoId = useId();
  const inputId = id || `fp-toggle-${autoId}`;

  return h(
    'label',
    { className: 'fp-toggle', htmlFor: inputId, title: label },
    h('input', {
      id: inputId,
      type: 'checkbox',
      checked,
      disabled,
      'aria-label': label,
      onChange: (event: ChangeEvent<HTMLInputElement>) => onChange?.(event.target.checked),
    }),
    h('span', { className: 'fp-toggle-track', 'aria-hidden': 'true' }),
    h('span', { className: 'fp-toggle-symbol fp-toggle-symbol--x', 'aria-hidden': 'true' }, SYMBOL_X),
    h('span', { className: 'fp-toggle-symbol fp-toggle-symbol--o', 'aria-hidden': 'true' }, SYMBOL_O),
    h('span', { className: 'fp-toggle-thumb', 'aria-hidden': 'true' }),
  );
}
