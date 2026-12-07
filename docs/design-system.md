# Explorer design system

## Foundations

`src/ui/tokens.css` defines the visual values and their semantic aliases. Use the semantic roles for surfaces, text, actions, focus, and status. Use the shared spacing, typography, radius, and control scales for component work. The cascade order is declared in the token stylesheet.

Keep raw visual values in the token file. The stylesheet uses native values where their behavior carries meaning, including `inherit`, `currentColor`, and `0`. Grid tracks and responsive breakpoints express layout.

The explorer loads the approved DM Sans variable font from the Worker. [Font license](../src/ui/fonts/dm-sans-OFL.txt)

## Shared components

The explorer uses the shared templates in `src/ui/views.ts` for navigation, buttons, fields, rows, status labels, and panels. Keep labels visible or accessible. Keep status labels legible without color, use native form controls, and preserve visible keyboard focus.

The file tree and note share the desktop workspace. On narrow screens, the library and note use their own pages. The same Details content opens as a dialog or pins beside the note, and preferences last for the current browser tab. The library, editor, checkups, and connections share the toolbar, type scale, and controls.

## Changes

Run `npm run check` after changing tokens or components. Stylelint rejects undefined tokens and hardcoded visual values in component CSS. The browser suite checks desktop and phone reflow and accessibility, then compares screenshots. Review deliberate layout or token changes before regenerating the affected baselines.
