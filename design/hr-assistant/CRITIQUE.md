# HR Assistant: critique

Self-scored, because no separate critic agent was used.

## Round 1 (merged direction, in the app's code)

Scan: no FAILs in the pending, danger or done states, at 390 px and 1440 px.

What I saw in the screenshots:
- **Screen-reader labels showed on screen** ("You:", "HR Assistant:" and the input label). The `.sr-only` style lives in `hr.css`, not in the panel's own styles. Fixed: the panel now has its own scoped copy.
- **The Done stamp covered the shop name.** Fixed in round 3.
- **A removal pushed Cancel onto a second line** at 390 px, because of the long confirm label. Fixed: the label is now "Remove shop" and the change reads "Active → Removed".
- **The phone placeholder was cut off.** Fixed: shortened to "Ask, or tell me what to change…".

## Round 2

- **Hold to remove:** reads clearly, with Cancel beside it at both widths.
- **The stamp still met the slip's title** when absolutely positioned. Fixed in round 3: it now sits in the flow above the result line, so it can't overlap anything at any width.

## Round 3

Done state at 390 px: clean.

| Criterion | Score |
|---|---|
| Clarity of instruction → change → confirm | 9 |
| Safety (hold for removals, cancel on new message) | 9 |
| Fit with the portal (navy header, Public Sans body) | 8 |
| Distinctiveness against generic chat widgets | 8 |
| Accessibility | 8 |

Accessibility notes:
- live region;
- labelled controls;
- 44 px targets;
- Space or Enter can hold to confirm;
- reduced-motion and forced-colours styles.

## Not verified

- real screen readers announcing the hold progress;
- ClearType rendering of Barlow Condensed on real Windows machines;
- touch-hold behaviour on real Android and iPhone devices.
