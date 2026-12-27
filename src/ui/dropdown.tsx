import { createElement, type SelectHTMLAttributes } from 'react';

// Chromium owns selection, typeahead and the anchored popup. A custom face
// lets long names truncate without losing the full text in the list.
export function Dropdown({ children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...props}>
      <button type="button">{createElement('selectedcontent')}</button>
      {children}
    </select>
  );
}
