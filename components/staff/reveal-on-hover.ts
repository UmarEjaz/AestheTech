/**
 * Classes for an edit button that shows when you point at its card, on any screen with a mouse or trackpad, and
 * always on touch screens, where there's no pointing. Keyboard focus shows it too. The card needs the `group` class.
 */
export const REVEAL_ON_HOVER = "[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100";
