// Tab wrap shared by the modal surfaces (confirm dialog, mobile drawer):
// Tab on the last and Shift+Tab on the first focusable element jump to the
// other end, and a focus outside the container is pulled back in. Returns
// true when it handled (and prevented) the key press.
export function wrapTabFocus(e: KeyboardEvent, container: HTMLElement, focusable: HTMLElement[]): boolean {
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) return false;
  const active = document.activeElement;
  if (!container.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return true;
  }
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
    return true;
  }
  if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
    return true;
  }
  return false;
}
