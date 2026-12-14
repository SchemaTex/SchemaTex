# 55 — Technology Radar Standard

Scope: engineering technology portfolio radars (adopt / trial / assess / hold) and their ring, sector and movement conventions.

Implementation: `src/diagrams/techradar/` (parser, rings, sectors, layout, renderer). Public guide: `website/content/docs/techradar.mdx`.

---

## 1. Scope & references

A technology radar is a portfolio view: each technology sits in one domain sector and one lifecycle ring, and its shape shows what changed since the previous edition. No formal standard exists. Schematex follows two de-facto conventions:

- **Thoughtworks Technology Radar** — ring vocabulary (Adopt, Trial, Assess, Hold) and the movement convention (moved in, moved out, new). <https://www.thoughtworks.com/radar>
- **Zalando tech-radar** — geometry: concentric rings crossed by perpendicular axes into quadrants, with blips placed deterministically. <https://github.com/zalando/tech-radar>

Schematex generalises the Zalando geometry from four quadrants to 1–8 sectors. Out of scope: scoring, adoption metrics, and time-series comparison between editions.

## 2. Symbol table

Blip **colour** is the ring. Blip **shape** is the movement since the previous edition.

| Shape | Text | `movement:` | Meaning |
|-------|------|-------------|---------|
| ● circle | `○` | `none` (default) | unchanged |
| ▲ triangle up | `▲` | `up` | moved in, toward the centre |
| ▼ triangle down | `▼` | `down` | moved out, toward the edge |
| ★ star | `★` | `new` | first appearance on the radar |

The legend marks moved items with ▲ / ▼ and new items with “(new)”. A key under the radar explains the shapes.

## 3. DSL grammar (EBNF)

```ebnf
radar      = "techradar" [ title ] "{" { section [ "," ] } "}" ;
section    = rings | items ;
rings      = "rings" [ ":" ] "[" { ring [ "," ] } "]" ;
ring       = name [ "{" prop { "," prop } "}" ] ;          (* prop: label | color *)
items      = "items" [ ":" ] "{" { item [ "," ] } "}" ;
item       = quadrant ":" name "[" attr { "," attr } "]" ;
attr       = ( "ring" | "movement" | "link" | "description" ) ":" value ;
movement   = "none" | "up" | "down" | "new" ;
color      = "#rgb" | "#rgba" | "#rrggbb" | "#rrggbbaa" ;
```

- `ring` is required on every item. `link` must start with `http://`, `https://`, `mailto:`, `/`, `./` or `#`.
- A value runs to the next comma or closing bracket; quote it when it contains one.
- Comments: `#`, `//`, `%%` between entries.
- There is no `quadrants:` section; declaring one is an error.

## 4. Layout rules

1. **Rings.** Rings come from the distinct ring names the items use (1–8, case-insensitive). Ring *k* of *N* has outer radius `R·(k+1)/N`: equal-width bands, innermost first.
2. **Default rings.** Eight defaults by position: Adopt (green), Trial (blue), Assess (amber), Hold (red), Ring 5–8. If every name used is a default, rings take default order and colour. Any other name makes every ring take the colour of its final position.
3. **`rings:` section.** Sets order only when it lists every ring in use. A partial list restyles only the rings it names.
4. **Sectors.** Sectors are the distinct quadrant names, in first-use order; 1–8 allowed. Geometry starts at 9 o'clock, then sectors are numbered in reading order (top to bottom, left to right). One sector is a full circle with its seam at 12 o'clock; two sectors give top and bottom halves; four give quadrants.
5. **Legend.** Each sector's legend sits in the left or right column beside it. Sectors in the upper half stack from the top; sectors in the lower half stack from the bottom.
6. **Blip placement.** Deterministic. Blips never overlap. The radar grows until every ring/sector cell fits, which matters most for crowded inner rings. Ring labels stay at the top, clear of blips.
7. **Numbering.** Blips are numbered by sector, then ring (innermost first), then declaration order. The legend lists them in that order.
8. **Tooltips.** Default 20% transparent. An alpha in the ring colour (`#rrggbbaa`) overrides the default. Tooltips are CSS `:hover`, no script.
9. **Limits.** Maximum 250 items, 8 rings, 8 sectors. Duplicate item names give a warning, not an error.

## 5. Canonical test cases

Each case should render with the stated structure. Coordinates are checked in layout tests.

1. **Single sector, two rings.** One quadrant, `adopt` and `trial`. One full circle, no dividers; two ring bands; numbers 1 (adopt) before 2 (trial).
2. **Four sectors, default rings.** The example in `website/content/docs/techradar.mdx`. Four quadrants read top-left, top-right, bottom-left, bottom-right; ring colours green / blue / amber / red.
3. **Movement shapes.** `up`, `down`, `new` and `none` items in one ring each. Shapes ▲ ▼ ★ ○; legend shows ▲ / ▼ and “(new)”.
4. **Custom rings with order.** `rings:` lists all four names in a non-default order (`hold, assess, trial, adopt`). Innermost ring is the first listed name; colours follow the listed position unless overridden.
5. **Rejected input.** An item without `ring:` fails with `item "…" needs a ring`. A `quadrants:` section fails with an explanation. A `javascript:` link fails.

## 6. Sources of truth

- Parser and validation: `src/diagrams/techradar/parser.ts`, `rings.ts`, `sectors.ts`.
- Behaviour narrative: `website/content/docs/techradar.mdx`.
