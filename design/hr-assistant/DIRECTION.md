# HR Assistant redesign: direction

## Brief (self-authored from the request and the codebase)

1. **What and who:** a single component in an existing web app: the HR Assistant (floating launcher plus panel) in the NexBridge Workforce HR portal for Retail and Operations (Ghana). It's used by HR administrators and officers, on desktop and on phones.
2. **The one job:** get an answer from the records in seconds, and make a change by saying it, safely. The design must make **instruction → proposed change → confirm or cancel → done (audited)** impossible to misread.
3. **Feel:** accountable, quick, calm. References from outside the web:
   - a bank teller's duplicate deposit slip;
   - a dispatch radio desk;
   - a signed delivery note.
4. **What exists:**
   - Brand: navy `#0b3d91` and blue `#1864cc`, the "NexBridge Workforce" name, and the two company logos.
   - Font: Public Sans across the app.
   - Real behaviour: `assistantService.js` (answers) and `assistantActions.js` (the change rule).
5. **Image generation:** not used. The component's richness comes from its own data and from shape.

## Current (before)

- A blue pill launcher, "Ask HR Assistant", bottom right.
- A white rounded panel: header with a bot icon, chat bubbles, suggestion chips, an input, and a footer disclaimer.
- It wears the **shadcn-dashboard** face in miniature: a generic chat widget, an icon in a tinted circle, pastel chips, and everything in rounded boxes.
- Nothing in it is about *this* product. It reads as a support chat on any SaaS site.
- **Keep:**
  - the launcher position;
  - Escape to close;
  - focus returning to the launcher;
  - `aria-live` on the conversation;
  - suggestions;
  - "Take me there" links;
  - the company scope in the header;
  - the honesty line (built-in rules, nothing sent anywhere).

## Category default refused

Intercom- or Drift-style chat bubbles: a blue gradient header, a robot or sparkle icon, a typing dots row, round avatars, and "How can I help you today?". AI assistants in 2026 add a sparkle ✨, a purple gradient and "Ask AI anything". **Refused:**
- the sparkle;
- the gradient;
- the robot;
- bubbles as the only grammar, because a proposed change is not a chat message, it's a document to sign.

## Three concepts

- **A — "The assistant is a duplicate counter slip."** (printed object.) Each proposed change is a perforated carbon slip with before → after columns. Confirming stamps it. Light cool ground, condensed type, orange accent, shape richness. Motion: the stamp drops.
- **B — "The assistant is a dispatch radio desk."** (media and place.) A dark console where answers stream in as a log. A change must be *armed* by holding Confirm for 1 second. Dark ground, mono type, teal accent, live-data richness. Motion: the log line streams in and the hold ring fills.
- **C — "The assistant is a delivery note handed across a desk."** (object, colour field.) A navy brand field. The proposal is a card that flips to a signed receipt. Colour-field ground, rounded type, yellow accent, colour-material richness. Motion: a 3D card flip.

## Content (the same in all three)

**Header:** HR Assistant · Retail · "Changes only when you confirm".

**Message 1 — assistant:** "Hi Akua. I answer from this system's records. I change something only when you tell me to, and only after you confirm."

**Message 2 — user:** "Who is late today?"

**Message 3 — assistant:** "3 people are late today at Retail:"
- Yaw Boateng · Warehouse · 09:17
- Kofi Adjei · Supervisor · 09:42
- Esi Quaye · Sales Rep · 09:05

**Message 4 — user:** "Set the geofence of Melcom Spintex to 200 m"

**Proposal — assistant:**
- Change geofence radius
- Melcom Spintex — Spintex Road, Accra
- Geofence radius: **150 m → 200 m**
- "Check-ins and visits at this shop pass only inside the new ring."
- Buttons: **Change radius** / Cancel
- Small print: "Nothing changes until you confirm. Logged in the audit trail."

**Done state:** "The geofence of Melcom Spintex is now 200 m." with "Logged · 10:42 · Akua Mensah".

**Input:** "Ask a question, or tell me what to change…"

## Decision (16 November 2026): a mix, chosen by the user

- **From A, the counter slip:**
  - a proposed change is a perforated slip, with the record, then **Now → After** in big condensed figures;
  - confirming stamps it "Done · time".
  - Why: a change to an audited system is a document you sign, not a chat line.
- **From B, the dispatch desk:**
  - **hold to confirm (1 s)** for anything that removes something (`proposal.danger`);
  - answer lists as ruled timetable rows, with figures in mono.
  - Why: a removal deserves a deliberate gesture, not a click.
- **From C, the delivery note:** the Workforce navy header band, so the panel belongs to the portal.
- **Lost from each:**
  - A: the orange Send button, so orange now means only "a change waiting for you";
  - B: the dark ground, which clashed with the light portal;
  - C: the flip, which hid the change, and the full navy field.

## Tokens

| Role | Value | Notes |
|---|---|---|
| Panel ground | `#fbfcfd` | |
| Ink | `#14202e` | |
| Muted ink | `#4c5a6b` | Measured 7.4:1 on the ground |
| Rule | `#d4dce6` | |
| Brand header | `#0b3d91` | |
| Pending accent | `#c2410c` | Only for a change waiting for you. White on it is 5.2:1. |
| Danger | `#b33434` | |
| Done | `#1b7a43` | |

**Type**
- **Public Sans** for body text: the portal's own face. A second body face inside one panel would read as a foreign widget.
- **Barlow Condensed 600/700** for the slip's headings and Now → After figures. It's narrow enough to set "150 m → 200 m" at 34px in a 400px panel, and its counter-slip feel comes from shop forms.
- **IBM Plex Mono** for times and figures in lists. It's already loaded by the app.

**Shape**
- Radius family: 4 px for the slip and controls, 14 px for the panel. Hairlines, no boxes inside boxes.
- The slip is the only thing with a hard offset shadow (4 px), because it's the only object you act on.

## Signature

- **Trigger:** confirm succeeds.
- **Frames:**
  - the action row collapses (180 ms);
  - the green "Done · 10:42" stamp drops from 2.4× to 1× while rotated −9° (320 ms, `cubic-bezier(.2,.8,.2,1)`);
  - the outcome line fades in.
- **Reduced motion:** the stamp appears in place with no scale.
- **Hold to confirm:** a fill sweeps left to right across the button over 1 s, and letting go early resets it. Reduced motion uses no sweep and shows the label "Keep holding…".

## Voice

Plain and exact: say what will change, to what, and that nothing happens until you confirm.
