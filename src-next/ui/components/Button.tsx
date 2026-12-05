import { createElement as h, type ButtonHTMLAttributes } from 'react';

/**
 * Button — the single control surface for actions.
 *
 * `variant`/`size` map to the class names the existing stylesheets already use,
 * so this stays a drop-in replacement during the per-screen migration.
 * Written with createElement (no JSX) so the primitives stay unit-testable at
 * the element level.
 */
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: string;
  size?: string;
}

export function Button({
  children,
  variant = 'primary',
  size = 'md',
  type = 'button',
  className = '',
  ...rest
}: ButtonProps) {
  const classes = ['fp-btn', `fp-btn--${variant}`, `fp-btn--${size}`, className].filter(Boolean).join(' ');
  return h('button', { type, className: classes, ...rest }, children);
}

/**
 * IconButton — square, icon-only actions (close, transport, row actions).
 */
export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  size?: string;
  label?: string;
}

export function IconButton({ children, size = 'md', type = 'button', className = '', label, ...rest }: IconButtonProps) {
  const classes = ['fp-icon-btn', `fp-icon-btn--${size}`, className].filter(Boolean).join(' ');
  return h('button', { type, className: classes, 'aria-label': label, title: label, ...rest }, children);
}
