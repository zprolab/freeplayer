import { createElement as h, type KeyboardEvent, type ReactNode } from 'react';

/**
 * SegmentedControl — mutually exclusive options (visualizer mode, import mode,
 * analysis quality, UI mode). Exposed as a radiogroup with roving tabindex and
 * arrow-key navigation while emitting the SAME class names as before.
 */
export interface SegmentedOption {
  value: string;
  label: ReactNode;
  title?: string;
}

export interface SegmentedControlProps {
  options?: SegmentedOption[];
  value: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
}

export function SegmentedControl({
  options = [],
  value,
  onChange,
  disabled,
  ariaLabel,
}: SegmentedControlProps) {
  const move = (delta: number): void => {
    if (disabled || options.length === 0) return;
    const current = options.findIndex((option) => option.value === value);
    const next = (current + delta + options.length) % options.length;
    const target = options[next];
    if (target !== undefined) onChange?.(target.value);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      move(1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      move(-1);
    }
  };

  return h(
    'div',
    {
      className: `seg-control${disabled ? ' seg-control--disabled' : ''}`,
      role: 'radiogroup',
      'aria-label': ariaLabel,
      onKeyDown,
    },
    options.map((option) => {
      const active = option.value === value;
      return h(
        'button',
        {
          key: option.value,
          type: 'button',
          role: 'radio',
          'aria-checked': active,
          // Roving tabindex: one tab stop for the whole group.
          tabIndex: active ? 0 : -1,
          className: `seg-control-btn${active ? ' seg-control-btn--active' : ''}`,
          disabled,
          title: option.title,
          onClick: () => onChange?.(option.value),
        },
        option.label,
      );
    }),
  );
}
