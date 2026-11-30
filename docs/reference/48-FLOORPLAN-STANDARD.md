# 48 — Floor Plan / Space Layout Standard Reference

*2D architectural floor plans and space layouts — **rooms** (rectilinear, dimensioned), **walls** with poché (solid-fill) rendering and automatic shared-wall merging, **openings** (doors with swing arcs, windows, archways) placed along walls, and a **furniture/fixture symbol catalog** (residential, kitchen/bath, classroom, event/banquet, office) placeable individually or as **arrays** (grids, rows, arcs of desks/tables/chairs). Schematex renders the conventional architectural plan-view vocabulary as semantic SVG from a text DSL designed for AI generation — with automatic area computation, dimension lines, and validation that catches the errors LLMs actually make (overlapping rooms, doors on non-shared walls, colliding furniture).*

> **Primary references (the standard landscape).** Floor-plan notation has **no single binding ISO/IEEE standard** — it is convention-driven, and the conventions are documented in a small set of canonical sources. Schematex treats the following as its baseline:
> - **Ramsey & Sleeper, *Architectural Graphic Standards*** (12th ed., Wiley / The American Institute of Architects) — the US reference used narrowly here for wall poché, door-swing quarter-arcs, window glazing lines, and plan-view fixture/appliance conventions.
> - **Neufert, *Architects' Data* (*Bauentwurfslehre*)** — the corresponding European architectural planning reference, particularly for metric spatial dimensions and layout practice.
> - **ISO 128 / ISO 129** — the international baseline for technical-drawing line conventions, hatching, and dimensioning.
> - **U.S. National CAD Standard (NCS v6)** — US drawing-set conventions for line weights, symbol classes, and annotation; useful when producing a US plan set, not a claim that the engine's metric-native geometry is US-specific.
> - **Banquet & event industry conventions** (BizBash / Cvent / Social Tables operational standards): 60″ (152 cm) round seats 8, 72″ (183 cm) round seats 10, 8′ banquet rectangle seats 8–10, dance floor ≈ 4.5 sq ft per guest, service aisles ≥ 60″ between table edges (chair-back to chair-back).
> - **Classroom/教育 layout practice** has no formal standard; the vocabulary (desk-chair units in rows/groups/semicircle, teacher desk, whiteboard run, cubbies, reading-corner rug) is stable across ConceptDraw/EdrawMax template libraries and ECERS-R environment-rating conventions. Documented here as the baseline, deviations welcome.
>
> *Honest framing (mirrors the network §0 note).* Because floor-plan notation is convention-driven, Schematex draws the architectural shell from the shared AGS/Neufert tradition, follows ISO 128 / ISO 129 for international linework and dimensioning, and uses NCS conventions where a US plan-set detail is needed. The narrow AGS-derived claim is wall poché, door swings, glazing lines, and plan-view fixture silhouettes — not that Schematex output is US-specific.

---

## 0. Positioning

**Floor plan is the highest-volume professional diagram request that currently has no text-DSL engine anywhere — not in Schematex, not in Mermaid, not on npm.** ChatDiagram production data (90 days, 2026-03→06): 455 chats whose *title alone* names a floor plan / room layout / seating chart — composition: **classroom layouts 31%, wedding/event seating 23%, residential 17%, commercial small-business 11%**. The requesters are teachers, wedding planners, shop owners, contractors — professionals who need a *printable, labeled, dimensioned* diagram, not a photorealistic render and not CAD.

**The decisive observation: users arrive with dimensions.** Real request titles: *"Small House Floor Plan (7m x 3m)"*, *"21'x21' Classroom Seating Layout"*, *"Wedding Tent Floor Plan (40x120)"*, *"Semi-Circle Wedding Seating (130 Chairs)"*. The input is already structured — rectangular spaces, explicit sizes, repeated objects. That is **exactly the DSL-friendly discrete structure** (declare structure → engine computes geometry), and exactly what image-generation models cannot deliver: a Nano-Banana picture has no measurable dimensions, no editable 4th desk row, no standard door swings.

**The competitive gap (verified 2026-06-09).** Every existing open-source floor-plan project is a mouse-driven editor, and most are dead (react-planner, last npm release 2019; blueprint3d, last push 2021). The only text→SVG attempt is a 2-star unpublished prototype (langalex/mermaid-floorplan). Mermaid's own floorplan feature request (mermaid-js/mermaid#6134) has been open since 2024-12 with no maintainer claim. Commercial vertical SDKs (@expofp/floorplan, 5.3K weekly downloads) prove developers pay to render plans in web pages; no generic open base layer exists.

**Scope boundary (defensibility).** Schematex `floorplan` targets the **measurable-and-editable** 80%: classroom arrangements, event seating, small residential/commercial plans, with industry-standard symbols. It does **not** compete for "dream home concept art" (multimodal image models win there) and does **not** attempt construction-document precision (CAD wins there).

**The dividing line that makes a DSL work here: the author gives the shell, the engine fills it.** Rooms, their sizes, and their positions come from the text. From there the engine is deterministic and does the tedious part — merging shared walls, hanging doors with correct swings, tiling chairs around tables, computing areas and dimension strings. The engine must never try to *infer* the building's own outline from a description of what is next to what. That inverse problem has no published standard to satisfy the way Newick or IEC 61131-3 pin down the other engines, and the academic algorithms for it (rectangular dualization, VLSI floorplanning, squarified treemaps) only produce *some* valid blocky arrangement, never the real to-scale building a professional asked for — some adjacency lists cannot even be drawn with rectangles.

---

## 1. Relation to Existing Schematex Engines

| Engine | Coverage | Why floorplan is different |
|---|---|---|
| `breadboard` (§26) | Physical component placement on a real coordinate grid | **Closest structural cousin** — both place typed symbols at physical coordinates in a metric space. But breadboard's space is a fixed prefab grid; floorplan's space is user-declared rooms with walls, openings, and free metric placement. |
| `flowchart` (§14) | Topology → auto-layout (Sugiyama) | Floorplan is the *inverse* problem: geometry is explicit (user gives dims/positions), the engine validates and renders. No graph layout involved in v0.1. |
| `network` (§35) | Typed icon catalog + boundary containers | Shares the "typed symbol catalog + container" pattern; floorplan rooms are metric containers with structural walls, not dashed logical boundaries. |
| `sld` / `circuit` | IEEE/IEC symbol standards | Same *stance* (published symbol conventions, redrawn as original line art); different domain. `floorplan` now covers electrical fitting placement and switch-to-luminaire `controls`; panel internals, circuit topology, and conductor routing remain in the `sld` / `circuit` boundary described in §8. |

**New core surface, deliberately small.** Floorplan introduces one genuinely new mechanism — *wall geometry with openings* (poché merge, gap punching, swing arcs). Everything else (parser, symbol library, validation, theming) follows existing patterns. No auto-layout solver in v0.1 (§8).

---

## 2. Vocabulary

### 2.1 Structural elements

| Element | Convention (AGS) | v0.1 |
|---|---|---|
| `room` | Rectangular space; walls drawn as solid poché (filled) bands centered on the room boundary; adjacent rooms share a single merged wall | ✅ |
| `extend` | L/T/U-shaped rooms as a union of axis-aligned rects (`extend <room> at x,y size WxH`); extension must share an edge; walls merge along the seam, area sums, label centers on the largest part. Mirrors how pros measure L-rooms (split into rectangles, sum). | ✅ |
| stairs | `stairs` / `stairs-l` / `stairs-u` / `spiral-stairs` plus the two-way shapes `stairs-split` (split-level landing, one flight up and one down side by side), `stairs-t` (bifurcated: one flight splitting left and right) and `stairs-imperial` (bifurcated with two return flights) — 0.28 m tread lines, walking line from a start circle to an arrowhead labelled `UP`/`DN`, 45° zigzag break line at the 4 ft cut plane, dashed treads beyond; every shape drawn `up` / `down` / `both` (§2.7); landings blank. `elevator` = shaft with X. | ✅ |
| room label | Name + auto-computed area (m² or sq ft), placed deterministically away from furniture and door swings; constrained rooms use a one-line compact label | ✅ |
| `door` (single swing) | Wall gap + door leaf + quarter-circle swing arc; hinge side and swing direction explicit | ✅ |
| `door` double / French | Two mirrored quarter-arcs | ✅ |
| `door` sliding / pocket | Gap with offset parallel leaf line (no arc) | ✅ |
| `door` bifold | Two tent peaks (closet doors) | ✅ |
| `opening` / archway | Wall gap with thin jamb lines, no leaf | ✅ |
| `window` (fixed) | Triple parallel glazing lines across a wall gap | ✅ |
| `window` sliding / casement / bay | `type` param: two offset panels / fixed + outward swing arc / trapezoid projection with splayed sides | ✅ |
| `wall` standalone segment (partition not enclosing a room) | Solid band | ⬜ deferred (compose rooms + openings instead) |
| dimension lines | Overall width/height + per-room segment dims along top/left exteriors; architectural 45° slash ticks (NCS convention) + centered text; ft′in″ formatting under `unit ft` | ✅ |
| north arrow / compass | `north [deg]` statement — circle + N arrow at the top-right of the dim band | ✅ |
| scale bar | Graphic bar, optional | ⬜ deferred |

### 2.2 Furniture & fixture catalog

Full vocabulary specified now (DSL/types never change to add more); **v0.1 column** = first release. v0.1 deliberately covers the four demand clusters completely: **classroom, event/banquet, residential living, kitchen/bath**.

**Residential / living** — all ✅: `bed-double` `bed-single` `bed-queen` `bed-king` `bunk-bed` `crib` `sofa` `loveseat` `sectional` (L-sofa) `armchair` `bench` `beanbag` `ottoman` `coffee-table` `side-table` `tv` `tv-stand` `fireplace` `floor-lamp` `rug` `wardrobe` `dresser` `nightstand` `bookshelf` `plant` `piano` (grand, auto bench) `piano-upright` `pool-table` `ceiling-fan` (overhead, dashed, underlay) `dining-table` (auto-seats chairs by length).
**Kitchen / bath** — all ✅: `counter` (run, dashed front edge) `wall-cabinet` (dashed — above cut plane) `kitchen-sink` (double-bowl) `stove` (4-burner) `range-hood` (dashed trapezoid) `fridge` `dishwasher` `island` `bar-stool` `toilet` `sink` (lavatory) `vanity` (double-basin) `bidet` `urinal` `bathtub` `shower` `washer` `dryer`.
**Classroom / office** — all ✅: `desk-chair` (student unit) `desk` (office desk, auto chair) `teacher-desk` (front-facing lectern/worktop, no auto chair) `desk-l` (corner workstation) `chair` `easel` `whiteboard` (wall-mounted run) `smartboard` `bookcase` `cubbies` (= labeled `counter`) `filing-cabinet` `lockers` `toy-box` `kidney-table` `round-table-4/6/8/10` `conference-table`.
**Event / banquet** — all ✅ v0.1: `round-table-6` (60″ default) `round-table-8` (60″) `round-table-10` (72″) `banquet-table` (8′ rect, seats both sides) `head-table` `stage` `dance-floor` (diagonal hatch) `bar` `dj-booth` `cocktail-table` (30″ high-top, no chairs) `podium` `row-chairs` (theater seating strip).
**Stairs / structural** — all ✅: `stairs` `stairs-l` `stairs-u` `spiral-stairs` `stairs-split` `stairs-t` `stairs-imperial` `elevator` `column`.
**Retail / warehouse** — all ✅ (0.9.3): `shelving` (gondola run, back-to-back spine + bays) `checkout` (POS counter + register) `clothing-rack` (round rail) `fitting-room` (booth + bench + curtain) `pallet-rack` (open frame, X-braced bays) `loading-dock` (roll-up door + bumpers) `forklift`.
**Salon / gym** — all ✅ (0.9.3): `salon-chair` (styling station + mirror) `shampoo-bowl` (backwash unit) `manicure-table` (auto-seats client + technician) `treadmill` `weight-bench` (auto barbell) `power-rack` `yoga-mat` (underlay).
**Restaurant / commercial kitchen** — ✅ (0.9.9, expanded from production evidence): `booth` (two facing benches + table between, restaurant booth) `prep-table` (stainless work table, dashed under-shelf) `range` (commercial 6-burner + oven) `walk-in` (insulated double-wall cooler/freezer + door) `commercial-sink` (three-compartment sink) `fryer` (twin fry vats) `grill` (0.9 m-deep charbroiler/griddle with grate and control strip). Targets `restaurant floor plan` / `commercial kitchen layout` (Google Ads US: ~2.4K / ~850 mo, the head commercial-floorplan terms).
**Electrical overlay** — ✅ (0.9.11, expanded): document-wide `symbols nec|iec` selects the drawing convention. The `nec` set follows ANSI Y32.9 / NEC plan conventions; `iec` follows IEC 60617, including semicircle sockets and lever switches used in European installation drawings.

- **Receptacles:** `outlet` `duplex-outlet` `gfci-outlet` `outlet-240v` `floor-outlet` `weatherproof-outlet`.
- **Switches and controls:** `switch` `switch-3way` `switch-4way` `switch-dimmer` `motion-sensor` `thermostat`.
- **Luminaires:** `light` `ceiling-light` `recessed-light` `wall-light` `pendant-light` `fluorescent-light` `emergency-light`.
- **Safety, communications, and distribution:** `smoke-detector` `data-outlet` `tv-outlet` `phone-outlet` `junction-box` `electrical-panel` `distribution-board`.

Wall-mounted fittings use `fixture <type> <instance-id> in <room> on <side> at N%`; room/ceiling items use `furniture <type> <instance-id> in <room> at x,y`. `controls <switch-id> -> <luminaire-id>[, ...]` draws a themeable dashed curve showing the functional switch-to-luminaire relationship. It is an operational annotation, not wiring topology.

**Site / outdoor** — ✅ (0.9.3, expanded from production evidence): `bench` (slatted freestanding seat) `fountain` (concentric courtyard basin and jets) `tree` (canopy disc) `car` (parking-stall footprint). A site/plot plan tiles the lot as adjacent zones (front yard · house footprint · driveway · back yard) with fixtures, trees, and cars on top.
**Deferred** ⬜: hospital/dental beds & chairs — add by demand evidence.

Symbols are original line art following the cited architectural/electrical conventions (same stance as network vs Cisco icons): thin stroke, white fill, no inline styles, themable via CSS classes (`sx-fp-wall`, `sx-fp-furniture`, `sx-fp-labels`, `sx-fp-control`, …).

### 2.3 Auto-seating rules (industry defaults baked in)

| Symbol | Rule |
|---|---|
| `round-table-N` | N chairs auto-distributed on the circumference; default diameter 60″ for N≤8, 72″ for N=10 |
| `dining-table` / `banquet-table` / `conference-table` | chairs auto-placed per 0.65 m of long edge, both sides |
| `head-table` | chairs one side only (facing the room) |
| `manicure-table` | one client chair + one technician chair, facing across the table |
| `row-chairs` | chairs at fixed 0.55 m pitch along the strip |

### 2.4 Per-seat occupant names — the seating chart (0.9.9)

Any auto-seating table accepts a `seats "Name" "Name" …` clause that writes an occupant onto each chair, turning a venue floor plan into the **seating chart** guests read off the wall. This is the deliverable behind the highest-volume untapped term in the cluster — `wedding seating chart` / `seating chart maker` (Google Ads US ~40K/mo combined) — which no text→SVG engine produces.

- **Order** follows the chair geometry: round tables clockwise from the 12-o'clock seat; rectangular tables fill the whole top edge left-to-right, then the whole bottom edge.
- **Mismatch is forgiving** (LLM-ergonomic): fewer names than chairs leaves the remaining chairs empty; more names than chairs ignores the overflow — never an error.
- **CJK quotes** are normalised like every label (`seats "张伟" "李娜"`).
- Named tables are placed as individual `furniture` statements (a seating chart names each table's guests), not via `grid`/`row` arrays.
- Names render horizontally (upright); rotate the table only when legibility allows.

### 2.5 Multi-floor plans (1.0.2)

A multi-floor document is one `floorplan` containing two or more `floor` sections:

```dsl
floorplan "Two-storey villa" unit m
stack horizontal

floor 0 "Ground Floor"
  room living "Living Room" at 0,0 size 6x5
  furniture stairs main-stair in living at 4.5,1 size 1.2x3

floor 1 "First Floor"
  room hall "Landing" at 0,0 size 6x5
  furniture stairs main-stair in hall at 4.5,1 size 1.2x3
```

- `floor <integer> "<label>"` starts a plate. Labels are optional; levels may be negative.
- `stack horizontal|vertical` selects plate assembly. All plates share one pixels-per-metre scale.
- A stair `id` is its cross-floor identity. The lowest occurrence is drawn `up`, the highest `down`, and every occurrence in between `both` (§2.7), unless the author gave that occurrence a direction word or a label. `stairs-split` always shows both flights and is not re-derived.
- Matching vertical-circulation ids whose world coordinates differ by more than 0.1 m produce an alignment warning.
- Structural and opening references never cross a floor boundary. A reference to an id that exists only on another floor is an error naming both levels.
- A one-floor level-0 document keeps the legacy SVG path byte-for-byte: no plate wrapper or plate title is introduced.

### 2.6 Fire safety and evacuation overlay

Use the `evacuation` header (alias `escapeplan`) to put life-safety semantics on the same measurable room, wall, door, opening, stair, and multi-floor geometry. This mode adds ISO 7010 / ISO 3864 pictograms, authored cross-room escape routes, and a mandatory used-only legend; it does not introduce another geometry subsystem. Route anchors reuse floorplan room/symbol coordinates and declared openings, and the shared orthogonal routing helper supplies deterministic bends through those openings.

```dsl
evacuation "Office Escape Plan" unit m
compliance iso
sheet a3 landscape
room office at 0,0 size 6x5
room corridor below office size 6x2
room west left-of corridor size 3x2
room east right-of corridor size 3x2
opening between office corridor at 50% width 1.2
door between corridor west at 50% width 1.1
door between corridor east at 50% width 1.1
here in office at 3,2.5
exit-final westExit in west at 0,1 side west
exit-final eastExit in east at 3,1 side east
fire-extinguisher f1 in corridor at 1,0.3
fire-extinguisher f2 in corridor at 5,0.3
assembly-point muster outside at 3,9
route primary here -> corridor -> east -> eastExit
route secondary here -> corridor -> west -> westExit
legend: auto
```

The exact route form is `route [primary|secondary|accessible|rescue] anchor (-> anchor)+ ["label"]`. Room-to-room hops must cross a declared `door` or `opening`; the engine does not invent a passage. Chevrons are placed along the resolved polyline and point from the first anchor toward the last. `secondary` is dashed, so multiple independent alternatives remain distinguishable without text.

The exact coordinate-sign form is `[safety] kind [id] (in room at x,y | outside at x,y) [side wallside] [hand left|right] [rotate deg] [class "ABC"] ["label"]`. Canonical high-frequency kinds are `here`, `exit`, `exit-direction`, `exit-final`, `assembly`, `first-aid`, `aed`, `extinguisher`, `call-point`, and `hose-reel`. Common author vocabulary normalizes as follows: `emergency-exit`/`fire-exit` → `exit`; `exit-arrow`/`direction-arrow` → `exit-direction`; `assembly-point`/`muster-point` → `assembly`; `fire-extinguisher` → `extinguisher`; `fire-alarm`/`alarm-call-point` → `call-point`; `fire-hose-reel` → `hose-reel`; `defibrillator` → `aed`; `you-are-here` → `here`.

Signs remain pictogram-first: safe-condition plates are green, firefighting-equipment plates red, and no text is required for the mark to read. `exit-direction` is the E001/E002 running-person sign combined with the ISO 3864-3 supplementary direction arrow; the arrow is not represented as a free-standing ISO 7010 E-code. The Tier-M legend is always on and derives entries only from route styles, signs, and rated-door marks actually used. See [53 — Evacuation / Escape Plan Standard Reference](53-EVACUATION-PLAN-STANDARD.md) for the complete catalog and validation profiles.

### 2.7 Stairs drawn from each floor; two-way stairs (#106)

A plan is a horizontal section about 1.2 m (4 ft) above its own floor, so one stairwell looks different on every floor it serves. The engine draws each stair from the plan's floor:

| View | Where | Drawing |
| --- | --- | --- |
| `up` (default) | lowest floor | treads solid up to the 45° zigzag break line at the cut plane, dashed beyond (above the cut); UP at the start |
| `down` | top floor | nothing is cut, the whole flight is visible below: every tread solid, no break line; the walking line starts at the top of the flight, DN |
| `both` | any floor in between | the upward flight ends at the break line; beyond a second, parallel break line the flight from the floor below is seen from above, solid, with DN from this floor. Both arrows start where the reader stands. |

**Conventions followed, and their sources.**
- Cut plane, break line, solid-below / dashed-above: Architectural Graphic Standards (plan as a section at about 4 ft); the 45° double-line break across the run matches DIN 1356-1, which cuts at 1.0 m. Tread lines that meet a break line are split exactly at it.
- Walking line: DIN 1356-1 — a small circle at the start, an arrowhead at the end. Its start is the floor of this plan, so on a top floor it starts at the top of the flight and points down; the `UP`/`DN` word sits at that start (AGS / US drafting practice, where the label marks where the reader stands).
- Middle floors: the stacked-stair and switchback convention of a double break line — the up flight ends at one, the flight below disappears under the up flight at the other, and an UP and a DN arrow leave the same floor landing. A spiral stair's treads are too narrow for a double line, so its middle-floor view has one radial break line with UP and DN sweeping to it from either side.
- Split-level entry: the landing at the entry edge with the up and down flights leaving it side by side, separated by a divider (the "U stair with the landing at the entry" construction used for split-foyer entries). The down flight is wholly visible below the cut, so it has no break line; only the up flight breaks.
- Bifurcated stairs: one central flight to a landing, then two flights — perpendicular left and right (`stairs-t`) or returning alongside the central flight (`stairs-imperial`) — each broken at the cut like the second flight of `stairs-u`.

**Text.** UP/DN sit in the first tread beside the start circle, or on the landing for `stairs-split`, never across tread lines, and stay upright and unmirrored under any `rotate`/`mirror` (the glyph's own transform is undone around the text anchor). Type size 0.18 m and stroke weights are shared by every stair.

**DSL.** One trailing word on the stair, `up | down | both` (`dn` and a leading `direction` are accepted), plus three symbol names. `"UP"` / `"DN"` labels mean the same as the words, so older plans that labelled a descending flight `"DN"` now get the correct top-floor drawing. A stair that prints both words ignores a custom label and says so (`floorplan/stair-label-ignored`). Rejected alternatives:
- *Encode the view in the type name* (`stairs-down`, `stairs-u-both`, …): 7 shapes × 3 views is 21 names in the prompt vocabulary, and the multi-floor registration could no longer switch the view of the same stair id between floors.
- *A flight-by-flight statement* (`stair hall up 6 landing down 6`): it asks the author for tread counts and flight geometry the engine owns, and a split-level reduces to one symbol anyway. The engine draws as many 0.28 m treads as the size holds.

**Validation.** The new shapes use their bounding box for room containment, collision and door-swing checks, like `stairs-l`. Footprints: `stairs-split` 2.0 × 2.4 m (landing ≈ 0.36 of the length, at least 0.6 m), `stairs-t` 4.0 × 3.0 m, `stairs-imperial` 3.6 × 3.4 m.

**Not covered.** Scissor stairs (two interlocking flights in one fire shaft), winder treads, and a converging stair (two flights merging into one going up) are not separate shapes; draw them with two `stairs` items or request them.

---

## 3. DSL Grammar

Header keyword: `floorplan` (unique for `detect()`).

```ebnf
plan      ::= "floorplan" string? ("unit" ("m"|"ft"))? NL
              ("stack" ("horizontal"|"vertical") NL)? (statement | floor-section)*
floor-section ::= "floor" signed-int string? NL statement*
statement ::= room | extend | wall | north | door | window | opening | furniture | fixture | zone | array
room      ::= "room" id string? placement "size" dims ("fill" color)?
              ("nolabel" | "label-role" ("normal"|"primary"|"secondary"|"hidden"))?
extend    ::= "extend" id placement "size" dims        (* L/T/U rooms; must share an edge *)
north     ::= "north" num?                             (* compass, clockwise deg, default 0 *)
wall      ::= "wall" ("exterior" | "interior" | "between" id id) "thickness" num
placement ::= "at" coord
            | ("right-of"|"left-of"|"above"|"below") id ("offset" num)?
            | ("align" ("start"|"center"|"end"))?          (* with relative placement *)
opening-placement ::= "at" pct | "from" ("start"|"end") num
                    | ("before"|"after") id "gap" num
door      ::= "door" (wallref | "between" id id) opening-placement
              ("width" num)? ("hinge" ("left"|"right"))? ("swing" ("in"|"out"))?
              ("type" ("single"|"double"|"sliding"|"pocket"|"bifold"))? ("id" id)?
window    ::= "window" wallref opening-placement ("width" num)? ("type" ("fixed"|"sliding"|"casement"|"bay"))? ("id" id)?
opening   ::= "opening" (wallref | "between" id id) opening-placement ("width" num)? ("id" id)?
furniture ::= "furniture" type id? ("in" id) ("at" coord | "fit" ("margin" num)?)
              ("size" dims)? ("rotate" num)? ("mirror" ("x"|"y"))? stair-view?
              string? ("seats" string+)?
stair-view ::= "direction"? ("up" | "down" | "dn" | "both")   (* stair types only, §2.7 *)
fixture   ::= "fixture" type id? "in" id "on" wallside "at" pct ("size" dims)? string?
zone      ::= "zone" id string? "in" id "at" coord "size" dims ("keep-clear")?
array     ::= ("grid"|"row"|"arc") type "in" id
              ("rows" int)? ("cols" int)? ("count" int)?
              (("centers"|"within") coord coord)? ("itemsize" dims)? ("gap" num)? ("rotate" num)?
              ("center" coord)? ("radius" num)? ("from" num "to" num)?   (* arc only *)
wallref   ::= id wallside
wallside  ::= "north"|"south"|"east"|"west"
coord     ::= num "," num          dims ::= num "x" num          pct ::= num "%"
```

Notes for implementers (LLM-ergonomics, learned from the working POC):
- **All authored numbers are in `unit`** (default `m`). Catalog sizes and omitted opening widths are physical meter defaults converted into that source unit exactly once. Furniture `at` is **relative to its room's interior origin** (top-left).
- One document has exactly one header. Multi-floor content begins each level with `floor N`; a second header is a structural error at that line, not permission to mutate the document mode or unit.
- `door between A B` resolves the shared wall segment automatically and positions at `pct` along the *overlap*, not the full wall — the single biggest ergonomic win over coordinate-based door placement.
- Opening ids make measured façade chains explicit: `door hall south from start 0.3 width 0.9 id front`, then `window hall south after front gap 0.1 width 1.2 id w1`. References resolve in source order and must stay on the same wall.
- `fit [margin n]` rotates first, scales down without distortion, then centers the final envelope in the largest room part. `mirror x|y` reflects symbol geometry around its local center and never mirrors text.
- `wall exterior|interior thickness n` sets the structural hierarchy for the current floor; `wall between A B thickness n` overrides one shared boundary on that floor. Omitting all wall rules preserves the 0.2 m default everywhere.
- Comments: `#` to end of line. CJK quotes accepted as ASCII quotes (Schematex house rule).
- `grid … count N` truncates row-major (27 desks in a 5×6 grid — the real classroom case).
- `centers p1 p2` names the first/last item centers explicitly. `within p1 p2` names hard outer bounds: layout subtracts item footprints, checks rows/cols/itemsize/gap as one group, and places nothing when the group cannot fit. Legacy `area` is accepted as a `centers` alias but is no longer canonical.
- `zone … keep-clear` is protected geometry. It is deliberately different from a `rug` underlay: furniture may sit on a decorative rug, but any item intersecting a keep-clear zone is an error.
- Wall-mounted objects use `fixture … on <side> at N%`; the anchor resolves against the current exterior wall segment, so room resizing cannot silently push a panel outside.
- `extend` grows a room into an L/T/U shape; side wallrefs (`door living east …`) then position along the **concatenated exterior segments** of that side (interior seams between parts are skipped), and `pct` selects the segment + position deterministically.
- On a multi-part room, furniture must be covered by the part union — a sofa straddling the notch is an error naming the uncovered m².
- `arc` places items on a circular arc facing center (semicircle classrooms, ceremony seating).

### 3.1 Canonical example (compressed)

```
floorplan "Two-Bedroom Apartment — 68 m²" unit m
room living  "Living Room" at 0,0 size 5.2x4.2
room kitchen "Kitchen" right-of living size 3.0x4.2
room hall    "Hallway" below living size 2.0x2.6
door hall west at 50% width 1.0
opening between living kitchen at 35% width 1.2
window living north at 30% width 1.8
furniture sofa in living at 0.25,2.9
grid desk-chair in class rows 5 cols 6 count 27 centers 5,7 25,23   # explicit first/last centers
```

---

## 4. Layout & Rendering Rules

1. **Coordinate space.** Meters internally (ft inputs converted on parse, 1 ft = 0.3048 m); y-down; renderer scales (default ≈ 55 px/m, configurable).
2. **Walls.** Thickness 0.2 m default. Optional exterior/interior/per-room-pair rules resolve into deduplicated wall segments centered on room boundary lines. Two adjacent rooms still share one band, and each opening inherits that segment's thickness.
3. **Openings.** Punch a white gap in the wall band, then draw the symbol: door = leaf line + quarter arc (90°) from hinge jamb, swing into the owning room by default; window = 3 glazing lines + jamb caps; archway = jamb lines only. Opening width clamps to fit its wall segment minus 0.05 m margins.
4. **Z-order.** room fills → furniture → walls → opening symbols → labels → dimension lines. (Walls over furniture keeps poché crisp when furniture abuts a wall.)
5. **Labels.** Layout scores a stable center-out candidate grid against furniture envelopes and door-swing sectors. Constrained rooms render the name only; larger rooms keep name + area. `label-role primary|normal|secondary|hidden` expresses semantic hierarchy; `nolabel` remains the explicit hidden shorthand. When the best spot would still cover a symbol with more than a third of the label, the label moves. Its text and halo are measured as rendered and kept off every symbol, hinged-door swing, zone caption and wall face (each wall's real half-thickness). Formats that keep the area come first — normal size, then small type on two lines, then small type on one line ("Bedroom 2  7.5 m²") — at the spot nearest the room centre with 0.08 m clear, then with 0.04 m, then at the clearest spot where the text touches nothing; only then the name alone, in the same passes. When no spot touches nothing, the clearest small-type spot is used if its text at most touches a line (the halo masks it). If even that fails and only stairs lie under the label, the room is a stairwell its stair fills and the stair symbol names it: the room name is not printed (escape plans keep it).
6. **Dimension lines.** Overall W and H always; per-room segment dims for rooms touching the top/left exterior. `unit ft` formats as `15'1"`.
7. **Areas.** `w × h` of the room rect (interior measure), 1 decimal in m², integer sq ft.
8. **Semantic SVG.** `<title>`, `<desc>` (room count + total area), `data-room`, `data-furniture`, `data-fixture`, and `data-zone` attrs, theme classes per element family. Scene keys are floor-qualified whenever multiple plates exist. No inline styles (house rule).
9. **Multi-floor plates.** Layout each floor independently, normalize each plate's real min bounds (including negative origins), choose one shared scale, then assemble plates in `stack` order with an exact 1.5 m visual gap. Plate groups carry `data-floor="<level>"`; plate titles use the declared label.

---

## 5. Default Dimensions (hard knowledge for sane LLM defaults)

| Thing | Default |
|---|---|
| Wall thickness | 0.2 m unless an exterior/interior/per-pair wall rule overrides it |
| Door width | 0.9 m wall-side form / 0.8 m `between` form (≈ 36″/32″) |
| Window width | 1.2 m |
| Archway (`opening`) width | 1.0 m |
| Student desk-chair unit | 0.6 × 0.75 m |
| Round table 8-top | 1.52 m (60″) + 0.45 m chair ring |
| Banquet 8′ table | 2.44 × 0.76 m |
| Dance floor | ≈ 0.42 m²/guest (4.5 sq ft) |
| Aisle between table edges | ≥ 1.5 m (60″ service aisle) |
| Min furniture-furniture gap before warning | 0 (touching allowed); overlap → error |

---

## 6. Validation (AI-readable errors — first-class, not afterthought)

Every error names the offending ids and a fix direction:

1. **Room overlap** — `rooms "bed1" and "bath" overlap by 0.40×2.60 m — move "bath" right-of "bed1" or shrink size`.
2. **Door/opening between non-adjacent rooms** — `door between "kitchen" and "bed2": rooms share no wall (gap 2.0 m on x-axis)`.
3. **Furniture collision** — Oriented-box (SAT) checks use each symbol's declared clearance envelope. Repeated items from one array produce one quantified `array-pitch-too-small` diagnostic instead of N² pair messages. Cross-array and explicit-item collisions remain pair diagnostics. **Underlay exemption:** decorative floor coverings (`rug`, `dance-floor`) and work surfaces (`counter`, `island`) may carry furniture; use a `keep-clear` zone when overlap is forbidden.
4. **Furniture outside room interior** — clamp is wrong (hides intent); preserve the authored geometry and warn with the overshoot amount.
5. **Opening wider than wall segment** — clamp + warning.
6. **Unknown furniture type** — list valid types (existing house pattern).
7. **Duplicate floor level** — error and name the repeated level.
8. **Cross-floor reference** — error when a room/opening/furniture reference resolves only on another floor; include the source and target levels.
9. **Stairwell mismatch** — warning when matching stair ids differ by more than 0.1 m in plan coordinates.
10. **Array fit** — `within` validates required vs available width/height before placement and reports one `array-does-not-fit` error with rows, columns, item size, and gap.
11. **Protected-zone obstruction** — any furniture envelope crossing a `keep-clear` zone is an error naming both entities.
12. **Door-swing obstruction** — furniture crossing a single/double hinged door's swept sector emits `floorplan/door-swing-obstructed`; sliding, pocket, and bifold doors do not claim a quarter-circle sector.
13. **Capability mismatch** — curved boundaries and MEP routes are rejected by the public capability contract; they are never silently approximated with rectangles or furniture points.
14. **Stair label not drawn** — `floorplan/stair-label-ignored` when a stair that prints both UP and DN (`both`, `stairs-split`) carries a custom label; the label is reported rather than dropped silently.

Layout emits stable typed diagnostics (`code`, `phase`, `line`, `floor`, `entityIds`, `hint`). Human-readable `errors`/`warnings` are compatibility views, not strings that callers must regex-classify.

---

## 7. Canonical Test Cases

1. **Two-bedroom apartment** (residential cluster): 7 rooms via relative placement, 7 doors (incl. `between` + hinge/swing variants), 7 windows, 18 furniture items, ft′in″ off (`unit m`). Asserts: shared-wall merge produces no double-thickness bands; area sum = 68.76 m² ±0.1 (the title's "68 m²" is the rounded marketing number); all door arcs inside their owning rooms.
2. **27-desk classroom** (`unit ft`): `grid … rows 5 cols 6 count 27` truncation; whiteboard run on north wall; dims render as `32'`/`26'`. Asserts: exactly 27 desk-chair groups; truncation drops the *last row's tail*, not random cells.
3. **120-guest wedding reception**: 15 × `round-table-8` via two grids + one row, `dance-floor`, `head-table`, two south doors. Asserts: 15×8 = 120 chairs total; **no furniture-collision warnings** at the documented spacing; collision warning *does* fire when the grid area is squeezed below the chair-ring envelope spacing (negative test).
4. **Mixed validation plan**: overlapping rooms + door between non-adjacent rooms + desk placed outside room → exactly 2 structural errors and 1 furniture warning, each with a quantified overlap/gap/overshoot.
5. **Minimal smoke**: one room, one door, one window, no furniture — parses, renders, `<desc>` reports "1 room, 12.0 m²".
6. **Two-storey villa**: two labelled floor plates with a shared stair id. Asserts: shared scale, inferred `up`/`down` views (and `both` on every middle floor of a taller stack), 1.5 m plate gap, cross-floor reference error, duplicate-level error, alignment warning above 0.1 m, and no warning at exactly 0.1 m. A separate regression asserts a level-0 single-floor SVG is byte-identical to the pre-1.0.2 output.

Working POC (parser + renderer + the three scenario renders, zero-dep JS): `../CoCEO/daily/2026-06-09-floorplan-poc/` — reference implementation for geometry (wall merge, arc direction, dim lines), **not** for code style (it predates this spec; no svg.ts builder, no theme classes, no collision validation).

---

## 8. Non-Goals / Deferred (decided, not forgotten)

- **Auto-layout from adjacency constraints only** ("kitchen next to living, no coordinates") — this is the "derive the shell" case §0 rules out, and it stays out. v0.1 is explicit dimensions plus relative placement, which covers the observed demand.
- **Polygon-vertex rooms** — `extend` (rect union) covers rectilinear L/T/U natively; a `polygon` vertex-list escape hatch (rectilinear-validated, later relaxed to 45°) is reserved syntax for a fast-follow. **Diagonal (45°) walls** = fast-follow; **curved/arc walls** = deferred — evidence: the RPLAN corpus (80k real residential plans) is fully axis-aligned, and RoomSketcher gates curved walls behind its Pro tier. Bay windows (the most common curved-ish feature) are covered by `window … type bay`.
- **HVAC/plumbing runs**, **3D/isometric**, **furniture clearance codes** (ADA/fire egress) — all deferred. Multi-floor plate assembly and stair registration are implemented in 1.0.2; per-floor stair views and two-way stair shapes in §2.7.
- **Electrical wiring design** — conductor runs, home runs back to the panel, circuit numbering, and load calculations are not supported. `controls` shows which switch operates which luminaire; it does not say how cable is pulled. Panel internals and schedules remain `sld` / `circuit` territory.
- **Photorealism** — permanently out of scope; that is the image-model lane.
