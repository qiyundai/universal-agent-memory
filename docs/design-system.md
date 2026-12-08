# Explorer design system

## Foundations

`src/ui/tokens.css` defines the visual values and their semantic aliases. Use the semantic roles for surfaces, text, actions, focus, and status. Use the shared spacing, typography, radius, and control scales for component work. The cascade order is declared in the token stylesheet.

Keep raw visual values in the token file. The stylesheet uses native values where their behavior carries meaning, including `inherit`, `currentColor`, and `0`. Grid tracks and responsive breakpoints express layout.

## Shared components

The explorer uses the shared templates in `src/ui/views.ts` for navigation, buttons, fields, rows, status labels, and panels. Keep labels visible or accessible. Keep status labels legible without color, use native form controls, and preserve visible keyboard focus.

UAM uses the self-hosted DM Sans variable font. The desktop file tree stays beside the note. On smaller screens, the library and note use separate views. The same Details content opens in a dialog or pins beside the note. [Font license](../src/ui/fonts/dm-sans-OFL.txt)

The sign-in and setup pages share the explorer’s typography, colors, and controls. Their preview shows the same file tree and note structure using example content. Each step tells people what happens when they continue.

## Changes

Run `npm run check` after changing tokens or components. Stylelint rejects undefined tokens and hardcoded visual values in component CSS. The browser suite checks desktop and phone reflow and accessibility, then compares screenshots. Review deliberate layout or token changes before regenerating the affected baselines.
