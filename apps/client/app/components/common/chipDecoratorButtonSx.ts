/**
 * `sx` for a button placed in a Joy `Chip` start/end decorator. Joy styles both decorator slots
 * `pointer-events: none`, so without this a mouse click lands on the Chip instead of the button.
 * Joy's own `ChipDelete` applies the same override; prefer it for a plain remove action.
 */
export const CHIP_DECORATOR_BUTTON_SX = { pointerEvents: 'visible' } as const;
