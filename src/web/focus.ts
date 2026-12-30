/**
 * A `ref` for a field or menu item that takes the keyboard when it appears. The browser honours the `autofocus`
 * attribute only once per page load, so a field opened later needs this. (A `<dialog>` opened with `showModal`
 * honours the attribute every time, and mounts before it is open: keep `autoFocus` there.)
 */
export const focusOnMount = (el: HTMLElement | null): void => el?.focus({ preventScroll: true });
