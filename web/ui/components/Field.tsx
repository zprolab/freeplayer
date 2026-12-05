import { createElement as h, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';

/**
 * TextField / Select — form primitives wrapping the class names the app already
 * uses (`.edit-input`, `.search-input`, `.plugin-select`), so adopting them
 * changes no pixels.
 */
export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  mono?: boolean;
}

export function TextField({ className = 'edit-input', mono = false, ...rest }: TextFieldProps) {
  return h('input', { type: 'text', className: `${className}${mono ? ' mono' : ''}`.trim(), ...rest });
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  children?: ReactNode;
}

export function Select({ children, className = 'plugin-select', ...rest }: SelectProps) {
  return h('select', { className, ...rest }, children);
}
