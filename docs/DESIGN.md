# Design

Status: **approved by the owner on 2026-11-30 (D-005).** The binding visual
reference is the published V3 homepage artifact (design canvas
`f6342d4b-b62c-490e-98cb-b9140225a125`, version `1796020509-155e`). It is
reproduced, not reinterpreted. The detailed specification, reference
screenshots, measurements, demonstration data and the verification tool are
held privately by the owner and are not in this repository; ask the owner for
the handoff package before implementing. This file carries the decision, the
tokens and the rules.

## Direction

A sports-data publication, not a bookmaker and not a SaaS template. Think
"results desk": calm surface, dense but legible tables, numbers that line up,
editorial text for the analysis. Reference qualities: Linear (type precision,
consistency), Vercel (grid, restraint), Sofascore (sports data handling), The
Athletic (paid editorial reading), Stripe (forms, clarity). Borrow qualities,
not layouts or assets.

The one sentence the design must prove: **"Výsledky neschováváme. Ani ty
špatné."** The history table is the hero of the product, not decoration.

The approved artifact carries that direction with a dark default surface, a
mint accent, uppercase display headings in Archivo and a public performance
dashboard in the hero. Where the wording below and the artifact differ, the
artifact decides the appearance and this file records why the rule existed.

## Tokens

Values are taken from the approved artifact without change. Both themes carry
the same names, and the desktop and mobile layouts carry the same values, so
one set per theme is enough. In the implementation they are CSS custom
properties on the root element, switched by theme.

| Token      | Dark (default)                         | Light                           |
| ---------- | -------------------------------------- | ------------------------------- |
| `bg`       | `#0A0C0B`                              | `#F6F7F4`                       |
| `surface`  | `#111513`                              | `#FFFFFF`                       |
| `raised`   | `#181D1A`                              | `#EEF1EC`                       |
| `border`   | `#232A26`                              | `#DCE1DD`                       |
| `input`    | `#5A665F`                              | `#88918B`                       |
| `ink`      | `#F2F4F1`                              | `#101412`                       |
| `muted`    | `#9AA39E`                              | `#5B635E`                       |
| `accent`   | `#4FE3A1`                              | `#0F7A4D`                       |
| `onaccent` | `#04130C`                              | `#FFFFFF`                       |
| `win`      | `#4FE3A1`                              | `#14733F`                       |
| `loss`     | `#FF6B5C`                              | `#B42318`                       |
| `pend`     | `#F0B93B`                              | `#865C00`                       |
| `void`     | `#8E9892`                              | `#5B635E`                       |
| `winbg`    | `rgba(79,227,161,0.12)`                | `rgba(20,115,63,0.10)`          |
| `lossbg`   | `rgba(255,107,92,0.12)`                | `rgba(180,35,24,0.08)`          |
| `pendbg`   | `rgba(240,185,59,0.12)`                | `rgba(138,95,0,0.10)`           |
| `voidbg`   | `rgba(142,152,146,0.14)`               | `rgba(91,99,94,0.10)`           |
| `glow`     | `0 0 56px -14px rgba(79,227,161,0.30)` | `none`                          |
| `heroglow` | `rgba(79,227,161,0.10)`                | `rgba(15,122,77,0.0)`           |
| `grid`     | `rgba(255,255,255,0.035)`              | `rgba(16,20,18,0.05)`           |
| `ctabg`    | `#0A0C0B`                              | `#0E1512`                       |
| `ctaink`   | `#F2F4F1`                              | `#F2F4F1`                       |
| `ctamuted` | `#9AA39E`                              | `#A7B0AB`                       |
| `ctaglow`  | `rgba(79,227,161,0.14)`                | `rgba(79,227,161,0.16)`         |
| `shadow`   | `none`                                 | `0 1px 2px rgba(16,20,18,0.04)` |
| `areafill` | `rgba(79,227,161,0.10)`                | `rgba(15,122,77,0.08)`          |

Two constants sit outside the themed set and are identical in both: the
demonstration banner background `#F0B93B` and its text `#1A1300`.

Geometry that the artifact fixes and the implementation keeps: content width
1240 px centred (page margins 100 px at the 1440 px reference width), mobile
gutters 24 px, section padding 128 px top and bottom on desktop and 64 px on
mobile, radius 10 px on buttons and the theme toggle, 16 px on cards and the
results table, 20 px on the hero dashboard card and the free-tip card, 6 px on
result badges, hairlines 1 px.

Type scale, desktop then mobile: hero H1 80/76 then 36/38, section H2 56/56
then 34/36, final CTA H2 72/72 then 38/38, large metric 72/72 then 56/56,
dashboard figure 64/64 then 52/52, all Archivo 800 uppercase except the
metrics. Body 20/30 and 18/28 lead text, 16/26 and 15/22 supporting text in
Geist. Labels and figures that must align use Geist Mono and
`font-variant-numeric: tabular-nums`. Non-breaking spaces stay between a
number and its unit or percent sign.

Three families are self-hosted: Archivo (800 only), Geist and Geist Mono (400,
500, 600, 700). Licences ship with them. The artifact declares weight 700 once,
for the dashboard card title, but it only ever loads the 800 face, so that
declaration resolved to 800 in the reference render: measured, with no
synthetic bolding and no pixel difference. The implementation declares 800
there, which keeps the reference appearance and removes a declaration that
would silently change the title if a 700 face were ever added. Note on the typefaces: Geist (like
Inter, which the current build uses) appears on community lists of fonts
associated with generic AI-built sites. It is still a sound, legible choice
with good figures, and in the approved artifact the display voice comes from
Archivo rather than from it; distinctiveness here must come from data
presentation, copy and restraint, not from the font.

Two light-theme values differ from the artifact, by the smallest step that
reaches WCAG AA (D-024): `input` was `#8A938D` (the control outline measured
2.94:1 on `bg`, now 3.02:1 against the 3:1 non-text rule) and `pend` was
`#8A5F00` (the pending badge on its tint over a hovered table row measured
4.34:1, now 4.56:1 against 4.5:1). `pendbg` keeps its value. No other colour
differs from the artifact, and no colour may be adjusted further without a new
decision.

Spacing is not a free scale: the values are those of the artifact. They are
multiples of 2 px, in practice 6, 8, 10, 12, 14, 16, 20, 24, 28, 32, 36, 40,
44, 48, 56, 64, 72, 80, 104, 128, 136 and 144. Two deliberate exceptions exist,
the 3 px accent rule under a metric and the 9 px banner padding.

Responsive bands, approved in D-005: desktop from 1280 px with the 1240 px
container, tablet 768 to 1279 px using layouts derived from the original
components, mobile below 768 px. The appearance at 1440 and 390 px is
preserved exactly; the bands between them are derived, reviewed from
screenshots and never described as pixel-perfect. The accepted way to verify
the appearance at those two widths is same-renderer equivalence (D-024): the
implementation against the artifact rendered by the same browser, with the
verification tool and its thresholds unchanged, reproduced by a reviewer who
did not write the change. The original reference PNGs are kept unchanged; a
comparison against them is renderer-dependent and did not all pass.

Themes: dark by default, light fully supported, a manual toggle with a
persisted preference and no wrong-theme flash on first render. The mechanism
that prevents the flash must work within the security headers the project
already sets and must not change them: there is no Content-Security-Policy
today (`next.config.ts` says why) and a nonce-based one belongs to SC-012, so
the theme script is written to accept a nonce later rather than to need a
policy change now.

Contrast must be measured, not assumed: `src/lib/design/contrast.ts` already
has a checker with tests. Every token pair used for text gets a test, in both
themes.

## Rules

Source tags: **[WCAG]** WCAG 2.2 AA requirement, **[CWV]** Google Core Web
Vitals guidance, **[Baymard]** Baymard Institute checkout/form research,
**[NNg]** established Nielsen Norman Group usability guidance, **[Slop]**
patterns widely called out as generic AI design in designer communities,
**[P]** product or taste decision for this project (not research).

### Accessibility (1 to 20)

1. Text contrast at least 4.5:1, large text (24 px, or 18.66 px bold) 3:1. [WCAG]
2. UI component boundaries and focus indicators at least 3:1 against adjacent colours. [WCAG]
3. Win/loss/pending is never colour-only: always a text label or symbol too (e.g. "Výhra", "Prohra", "Čeká"). [WCAG]
4. Every pointer target at least 24 × 24 CSS px, or spaced so a 24 px circle does not overlap another target; aim for 44 px on primary mobile actions. [WCAG]
5. Visible focus on every interactive element; never `outline: none` without a replacement. [WCAG]
6. A focused element must not be fully hidden by a sticky header, cookie bar or toast. [WCAG]
7. Full keyboard path for sign-up, sign-in, 2FA, checkout, cancel, filters. [WCAG]
8. Skip link to main content on every page. [WCAG]
9. One `h1` per page; headings in order; landmarks (`header`, `nav`, `main`, `footer`). [WCAG]
10. Data tables use `<table>`, `<th scope>`, a `<caption>`; never div grids for tabular data. The approved artifact draws the results table as a CSS grid, so the implementation keeps table semantics and reproduces that appearance with `display: grid` on the table elements. [WCAG]
11. Charts have a text alternative: the same numbers available as a table or summary sentence. [WCAG]
12. Form fields have visible labels, not placeholder-only labels. [WCAG]
13. Errors are announced (`aria-live` or focus to the error summary) and say how to fix. [WCAG]
14. Authentication must not require a cognitive test: allow paste and password managers in all password and code fields. [WCAG]
15. Do not ask for the same information twice in one flow; prefill what is known. [WCAG]
16. Help and contact are in the same place on every page (footer link at minimum). [WCAG]
17. Respect `prefers-reduced-motion`; nothing auto-animates longer than 5 s. [WCAG]
18. Content reflows at 320 px wide with no horizontal scroll except data tables, which scroll inside their own container with a visible hint. [WCAG]
19. Text resizes to 200 % without loss; no fixed-height text containers. [WCAG]
20. `lang="cs"` on the document; Czech typographic quotes and non-breaking spaces before single-letter prepositions. [WCAG] [P]

### Performance (21 to 30)

21. LCP at most 2.5 s, INP at most 200 ms, CLS at most 0.1, at the 75th percentile, mobile. [CWV]
22. The LCP element on every page is text or a table, not an image or a chart. [CWV] [P]
23. Fonts self-hosted, `font-display: swap` with metric-adjusted fallback. Three families (Archivo for display, Geist, Geist Mono), amended by D-005 from the earlier limit of two; Archivo is loaded at weight 800 only. [CWV]
24. Reserve space for charts, images and embeds (explicit width/height or aspect-ratio). [CWV]
25. Server-render history and analyses; client JS only for filters, charts and forms. [CWV]
26. No third-party script on pages that do not need it (Turnstile only on form pages, as the footer already does). [CWV]
27. Charts as inline SVG rendered on the server; no heavy chart library for a line chart. [CWV] [P]
28. Images: `next/image`, AVIF/WebP, sized to the slot. [CWV]
29. Measure LCP only when a change can affect it (layout, fonts, images, data loading); pure colour changes do not need a run. [P]
30. Performance budget, two numbers, both gzip: at most **150 kB of JavaScript in total for the first load** of a route, and at most **100 kB specific to the route**, meaning the chunks that route loads beyond those shared by every public route. They measure different things and both apply (D-024). [P]

### Typography and layout (31 to 45)

31. Body text minimum 16 px; `ink-muted` only at sizes where it passes rule 1. [WCAG] [P]
32. Reading width 60 to 75 characters for analysis text. [NNg]
33. All numbers that are compared (odds, units, ROI, dates in rows) use tabular figures and right alignment. [P]
34. Odds always two decimals with a comma (`1,85`); units one decimal (`1,5 j.`); money with a non-breaking space thousands separator (`1 890 Kč`). [P]
35. Dates in Czech format (`27. 11. 2026, 20:45`), time zone stated once on the page (Europe/Prague). [P]
36. One grid: 12 columns, 24 px gutter desktop, 16 px mobile. [P]
37. Vertical rhythm from the spacing values listed under Tokens only; no value that the artifact does not use. [P]
38. Hero is at most ~50 % of a desktop viewport and states what the service is in one sentence. [Slop] [P]
39. No headline without information; the H1 says what the page contains. [NNg]
40. Amended by D-005: the artifact uses short uppercase eyebrow labels above section headings, and they carry information ("Z veřejné historie", "Metodika"). Decorative badges that say nothing stay out. [Slop]
41. No "three cards with icons" feature rows; explain with real examples instead. The artifact's three cards carry figures from the record and the trust section is numbered text, not icon cards, so both stay. [Slop]
42. Cards only when items are independent and clickable; lists and tables otherwise. [Slop] [P]
43. Amended by D-005: borders carry the structure, and the only shadows are the resting card shadow in the light theme and the accent glow on the hero dashboard card in the dark theme. Nothing else casts a shadow. [Slop] [P]
44. Amended by D-005: the radii are those of the artifact (6, 10, 12, 16, 20 px as listed under Tokens). The eyebrow pill is the one fully rounded element. No other radius is introduced. [Slop] [P]
45. Amended by D-005: surfaces are flat except the three effects the artifact specifies, the hero radial glow with its 64 px grid overlay, the final CTA radial glow and the dashboard card glow. No glassmorphism, no neon, no gradient fills on text, buttons or cards. [Slop] [P]

### Data presentation and trust (46 to 65)

46. The full history is reachable in one click from every page and needs no account. [P]
47. Losses use the same row height, weight and position as wins. Never collapse, fade or paginate them away. [P]
48. Summary figures (tips, win rate, units, ROI, yield) show their period and sample size next to them. [P]
49. Every summary figure links to the rows it is computed from. [P]
50. Show the worst stretch (max drawdown, longest losing run) alongside the best. [P]
51. With fewer than ~30 settled tips, say the sample is too small to judge. [P]
52. Empty state is honest: "Zatím žádné vyhodnocené analýzy" plus when the first one is expected; no fake rows. [P]
53. Never mock data in production screenshots or OG images. [Slop] [P]
54. Odds shown are odds at publication, labelled as such; minimum odds labelled separately. [P]
55. Each analysis shows publication time; a delayed public view says it is delayed and by how long (already implemented). [P]
56. Pending, won, lost, void, push each have one fixed label and colour across the site: **Čeká**, **Výhra**, **Prohra** and **Vráceno**, identical on badges and in the message catalogue. "Vráceno" (stem "vrácen-") covers a tip in state `VOIDED` and a settled tip with result `VOID`; "Zrušeno" (stem "zrušen-") is reserved for `CANCELLED` (D-022, D-025). The two are never used for one another in any surface, feed or export (D-024). [P]
57. The chart shows cumulative units over time from real settled tips, with the zero line visible. [P]
58. Filters (sport, month, result) are links with URL state, so a filtered view can be shared. [NNg] [P]
59. Tables sort by date descending by default; sorting is announced to assistive tech. [WCAG] [P]
60. On mobile, history rows become a stacked layout, not a horizontally scrolling table: three lines in the artifact, match and profit, tip and odds, date and result badge. [P]
61. Methodology is one click from every figure ("Jak to počítáme"). [P]
62. Operator identity (name, IČO, address, contact) in the footer of every page. [P]
63. No logos of media, bookmakers or "as seen on". [P]
64. No testimonials unless real, attributable and consented. [P]
65. No bookmaker names as calls to action, no affiliate links, no "vsaď teď". [P]

### Copywriting (66 to 78)

66. Czech, plain, second person plural or neutral; consistent "vy"/"tvé" choice across the site (decide once). [P]
67. Describe the work, not the outcome: "rozbor, kurz, velikost sázky", never "vyděláte". [P]
68. Banned words in marketing copy: zaručený, jistý, garantovaný, bezrizikový, zbohatněte, exkluzivní tip. [P]
69. Buttons say what happens ("Zobrazit historii", "Předplatit Pro za 799 Kč měsíčně"). [NNg]
70. Sentence case in headings and buttons; no ALL CAPS buttons (current copy uses them, change in SC-005). [NNg] [P]
71. Numbers in copy are live from the database or absent. [P]
72. Every error message says what went wrong and what to do next, without blame. [NNg]
73. Responsible-gambling notice is short, factual, visible in the footer and on every analysis, with a link to help. [P]
74. No urgency devices: countdowns, "jen dnes", "zbývá 3 místa". [P]
75. FAQ answers real objections: what if I lose, how is ROI computed, how to cancel, refunds, invoices. [P]
76. Legal pages written for reading: headings, short paragraphs, effective date. [NNg]
77. Microcopy for empty, loading and error states exists for every data view. [NNg]
78. No emoji as icons or bullet points. [Slop]

### Forms, account and checkout (79 to 92)

79. Single-column forms. [Baymard]
80. Ask only for what is needed; checkout for a Czech consumer: email, name, payment, optional billing details for a company invoice. [Baymard]
81. Inline validation after the user leaves a field, not on the first keystroke; remove the error as soon as it is fixed. [Baymard]
82. Keep entered data after a validation error, including the payment form state the provider allows. [Baymard]
83. Show the total, interval, renewal date and cancellation terms before the pay button. [Baymard] [P]
84. Price includes the statement that the operator is not a VAT payer, as on the invoice. [P]
85. Cancellation is reachable from the account in at most two clicks, needs no email to support, and confirms the end date. [P]
86. After cancellation, the account shows "aktivní do …" and what happens then. [P]
87. Card declines show the reason class the provider returns and a way forward. [Baymard]
88. Password field: show/hide toggle, paste allowed, requirements shown before typing. [Baymard] [WCAG]
89. 2FA: allow paste of the 6-digit code, `autocomplete="one-time-code"`, recovery codes explained. [WCAG] [P]
90. Turnstile only where abuse is real (contact, newsletter, sign-up), never on sign-in retry loops for a legitimate user. [P]
91. Invoices list with download links in the account; filenames include the document number. [P]
92. Success states confirm what happened and what comes next (email sent, access active until…). [NNg]

### Mobile, components and consistency (93 to 100)

93. Design mobile first at 375 px; the paid daily analyses must be readable one-handed. [P]
94. Primary navigation: at most 5 items (Historie, Metodika, Ceník, Přihlášení/Účet); no mega menu. [NNg] [P]
95. Sticky elements at most one (header), at most 56 px tall on mobile. [WCAG] [P]
96. Use the existing primitives in `src/components/ui` (Button, Input, Card, States, ResultIndicator) and extend them; no parallel component sets. [P]
97. shadcn/ui only for complex interactive widgets (dialog, popover, select, tabs) when it saves real work; restyle to the tokens, never ship its defaults. [Slop] [P]
98. Motion limited to 150 to 200 ms opacity/transform for state changes. [P]
99. Every component has defined default, hover, focus, active, disabled, loading and error states. [NNg]
100.  Before a page is merged: screenshot at 375 and 1280 px, keyboard pass, axe check with zero serious issues, and the honest-data check (no number on the page that is not from the database). [WCAG] [P]

## Research notes

- WCAG 2.2 (W3C Recommendation, Oct 2023) added 9 criteria; the AA-relevant
  ones used above are target size 24 px, focus not obscured, accessible
  authentication, redundant entry, consistent help, dragging alternatives.
- Core Web Vitals "good" thresholds at the 75th percentile: LCP 2.5 s,
  INP 200 ms, CLS 0.1 (web.dev).
- Baymard: inline validation should avoid premature errors, clear errors as
  soon as fixed, and confirm valid input; a large share of sites still lack
  it.
- "AI slop" tells repeatedly named in community discussions: default
  gradients (purple/indigo), glow, emoji icons, pill badges, identical hero
  plus three cards layouts, unmodified component-library defaults, generic
  sans fonts. Reddit threads were not read directly for this document; this
  is a synthesis of secondary write-ups of those discussions and should be
  treated as taste guidance, not research.
