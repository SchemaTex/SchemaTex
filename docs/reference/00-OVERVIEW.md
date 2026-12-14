# 00 — System Overview

*Schematex 是什么、为谁服务、核心管道、文件结构。*

---

## What is Schematex?

> **Every diagram a doctor, engineer, or lawyer would actually use.**
> **Free. Fully open source. Made for AI.**

开源 TypeScript 库：Text DSL → SVG 渲染引擎，专注**遵循真实行业标准**的专业领域图表（standards-compliant domain-specific diagrams）。

**核心差异化（positioning）：** 通用图表工具（Mermaid / D2 / Excalidraw）把 diagram 当成"带标签的形状"；Schematex 把每个 diagram 背后的**领域标准当成一等公民**——parser、layout 算法、SVG symbol 全部按发布的标准实现，不是我们自己发明的。专业人群（临床医生、电气工程师、公司律师）原本就在画这些图，Schematex 让他们在软件里也能画对。

**四大 domain cluster：**

| Cluster | 覆盖图表 | 标准 |
|---------|---------|------|
| 👪 **Relationships** | genogram · ecomap · pedigree · sociogram · phylogenetic tree | McGoldrick 2020 · Hartman 1978 · NSGC · Moreno 1934 · Newick/NHX |
| ⚡ **Electrical & Industrial** | timing · logic gate · circuit schematic · block diagram · ladder logic · FBD · SFC · single-line diagram · state diagram · P&ID · breadboard | WaveDrom · IEEE 91 · IEEE 315 · Ogata · IEC 61131-3 (LD §6.3 + FBD §6.4 + SFC §6.5) · ANSI device numbering · UML 2.5 / Harel statechart · ISA-5.1 / ISO 10628 · Fritzing visual conventions |
| 🏢 **Corporate / Legal** | entity structure · cap table | Tier-based ownership hierarchy with percentage rollup |
| 🗄️ **Data modeling** | ERD (crow's-foot) | Chen 1976 + Everest 1976 + DBML-compat (27-ERD-STANDARD) |
| 🐟 **Causality / Analysis** | fishbone (Ishikawa) · venn/euler · decision tree · causal loop · Markov chain | Ishikawa 1968 cause-and-effect · Venn 1880 / Euler set-theoretic diagrams · Howard-Raiffa EV rollback / CART-sklearn / taxonomy · Sterman system-dynamics R/B loop detection (41-CAUSAL-LOOP) · Norris/Kemeny-Snell — engine computes stationary distribution + state classification (42-MARKOV-CHAIN) |
| 🔀 **Generic process** | flowchart | Sugiyama layered DAG + orthogonal routing (14-FLOWCHART-STANDARD) |
| 🏛️ **Business process** | BPMN 2.0 | OMG BPMN 2.0.2 / ISO/IEC 19510:2013 — pools/lanes, events, gateways, sequence + message flows (25-BPMN-STANDARD) |
| 🧩 **Software / UML** | use case diagram · sequence diagram · UML class · git graph · EPC | OMG UML 2.5.1 §18 (29-USECASE) · §17 — lifelines, messages, all 12 combined fragments (33-SEQUENCE) · §9–§11 class diagram (36-UMLCLASS) · Mermaid gitGraph parity — branch swimlanes, merges, cherry-pick (43-GIT-GRAPH) · ARIS event-driven process chain — event/function alternation validation (44-EPC) |
| 📊 **Research / Evidence synthesis** | PRISMA 2020 flow diagram | PRISMA 2020 (Page et al., BMJ 2021) — mandatory four-row Identification → Screening → Eligibility → Included layout with record counts, exclusion side-boxes, single/dual pipeline, scoping-review & IPD overlays (28-PRISMA-STANDARD) |
| 🗓️ **Project management** | PERT / CPM network · Gantt chart · IDEF0 function model | PMI PMBOK 7 + Moder 1983 — activity-on-node (AON/PDM) scheduling network; the engine computes ES/EF/LS/LF, total slack, project duration, and the critical path. FS/SS/FF/SF dependencies with lag/lead, three-point estimation (te + variance), milestones, swimlanes, time-scaled layout, and a **calendar Gantt** (`gantt`/`layout: gantt` — bars placed from the computed schedule, sections, weekday/continuous calendar, progress, today marker) (32-PERT-STANDARD) · FIPS PUB 183 IDEF0 — ICOM arrow placement (Input-left/Control-top/Output-right/Mechanism-bottom), diagonal box staircase, node numbering (45-IDEF0-STANDARD) |
| ⚙️ **Concurrency / discrete-event** | Petri net (place/transition) | Murata 1989 + ISO/IEC 15909-1 — bipartite places/transitions, token marking, weighted / inhibitor / read / reset arcs, immediate vs timed transitions; the engine validates the structure, fires a sequence, and computes the enabled-transition set (34-PETRINET-STANDARD) |
| 🖧 **Network / Infrastructure** | network topology (IT / CCTV) | Cisco-convention icons (redrawn) + hierarchical & spine-leaf models + ANSI/TIA-606 cabling colour + ONVIF CCTV roles — typed device catalog, typed annotated links (copper/fiber/wireless/serial/PoE/VPN/LAG with VLAN/speed/port), site/rack/subnet/VLAN boundaries, 8 layout modes; never drops a device/port/link, validates IP-in-subnet & VLAN range (35-NETWORK-STANDARD) · DFD + STRIDE threat model — per-element STRIDE mapping + trust-boundary-crossing detection (46-THREAT-MODEL-STRIDE) |
| 🛡️ **Risk & reliability** | fault tree · bowtie · event tree · FMEA · RBD | NUREG-0492 / IEC 61025 fault tree — MOCUS minimal cut sets + P(top) (37-FAULT-TREE) · CCPS/EI 2018 bowtie — barrier-based threat→knot→consequence (38-BOWTIE) · IEC 62502 / NUREG event tree — engine computes path frequencies (39-EVENT-TREE) · AIAG-VDA / IEC 60812 FMEA — engine computes RPN = S×O×D + Action Priority (40-FMEA) · IEC 61078 reliability block diagram — engine computes system reliability (series/parallel/k-of-n) + Birnbaum importance + SPOF (50-RBD) |
| 🧭 **Decision & comparison** | comparison · decision matrix · T-chart / Y-chart · pros-cons · double-bubble | Pugh 1991 controlled convergence / ASQ decision matrix — the engine computes the weighted-scoring winner (Σ weight×score, rank, vs-datum) · Hyerle Thinking-Maps double-bubble (unique traits fanned radially around each centre) · graphic-organizer T/Y-chart conventions; distinct from `matrix` (§18 quadrant *positioning*) — this is the *table* (51-COMPARISON-STANDARD) |
| 🏠 **Architecture & Space** | floor plan / space layout · evacuation / escape plan | Architectural Graphic Standards + US NCS floor plans with shared-scale multi-floor plates, stair registration, resolved exterior/interior/shared wall thickness, measured opening chains, rect-union `extend`, fit/mirror transforms, automatic collision-aware labels, 99-symbol furniture, computed dimensions, and door-swing validation (48-FLOORPLAN-STANDARD) · ISO 23601 / ISO 7010 / ISO 3864, NFPA 170 Ch.11, and UAE Civil Defence evacuation plans with 40 renderable safety-sign variants, orthogonal chevron routes, mandatory Tier-M legend, layer switching, and computed sheet scale/sign size (53-EVACUATION-PLAN-STANDARD) |
| 🏟️ **Sports & Tactics** | sports playbook (football / basketball / soccer) | AFCA X&O convention + numbered route tree on an NFL/NCAA-scaled field · FIBA/NBA half-court markings + coaching legend (cut solid / pass dashed / dribble wavy / screen T-bar) on hardwood · IFAB Law 1 pitch + tactics legend (pass solid / run dashed) — one `SportModule` per sport sharing parser/layout/renderer, formations & named routes & landmarks resolved to geometry, the pass-vs-run line convention honoured per sport (49-SPORTS-PLAYBOOK-STANDARD) |
| 📡 **Strategy & portfolio** | technology radar | Thoughtworks Technology Radar ring vocabulary + Zalando tech-radar geometry — 1–8 sectors, rings with label/colour, movement shapes (▲ in, ▼ out, ★ new), deterministic blip placement and numbered legend (55-TECHRADAR-STANDARD) |

**三大价值支柱（value pillars）：**

1. **Diagrams professionals actually use** — 每种图的符号、布局、DSL 语法都对应真实的发布标准。医生画 pedigree / 工程师画 ladder / 律师画 entity structure——他们本来就在画，Schematex 让他们在代码里也画对。
2. **Free & fully open source** — AGPL-3.0，不 telemetry，不锁 feature。无 D3、无 dagre、无 parser generator，纯 TypeScript 手写，KB 级 bundle，SSR-safe，嵌入任何 React/Vue/Svelte 项目。
3. **Made for AI** — DSL 为 LLM 生成而设计：考虑 CJK 引号/嵌套歧义等常见失败模式，错误信息 AI-readable，每种图型都有 pre-tuned prompt 配套。让 AI 管道能直接 emit diagram。

**关键区别：** Mermaid 用通用图布局（dagre/ELK），Schematex 用**领域特定布局算法**（genogram → generation-based layered layout；ecomap → radial layout；logic gate → DAG topological sort；ladder → fixed power-rail layout；phylo → rectangular/cladogram；etc.）。通用布局画不好这些图——这就是为什么 Mermaid 至今没有 genogram 或 ladder logic。

---

## Who Uses It?

### 直接用户（npm 消费者）
- 开发者在自己的应用中嵌入 genogram/ecomap/pedigree 渲染
- Markdown 工具（Obsidian、Notion-like）集成

### 终端用户（通过集成产品）
| 画像 | 场景 | 数据佐证 |
|------|------|---------|
| 社工/家庭治疗师 | 临床 genogram + ecomap（"标准三件套"） | 社工学生在学校必须做这三种图 |
| 医疗专业人士 | 家族病史 genogram、遗传风险评估 | Shemeeka Bayard 案例：临床 genogram，付费用户 |
| 遗传学研究者 | Pedigree chart 追踪遗传模式 | KD 2-5 低竞争关键词 |
| 学生 | 家庭治疗课程作业 | genogram maker 4,700 US 月搜 |
| 教师/学校心理师 | 课堂 sociogram 识别孤立学生、优化分组 | sociogram 1,400 US 月搜, KD 2 |
| 组织发展顾问 | 团队非正式影响力映射、信息流分析 | HR/OD 领域标准工具 |
| 执法/情报分析师 | 犯罪网络分析、嫌疑人社交圈映射 | FBI Law Enforcement Bulletin 推荐方法 |

### 商业联动
Schematex 计划作为 MyMap.ai 和 ChatDiagram.com 的渲染基础层（替换路径进行中，尚未上线）。开源 (AGPL-3.0) 获取社区贡献和分发，商业产品在其上提供 AI 生成 + 编辑 + 导出；不能接受 AGPL 的第三方 SaaS 可购买商业授权。

EE diagram 系列面向工程师/教育市场，差异化切入点：无 JavaScript 依赖的纯 SVG 渲染（Schemdraw 是 Python-only，draw.io 需要庞大运行时），可嵌入任何前端框架。

### 开源用户三分层（谁来 star / 谁来 deploy / 谁来付费）

| 层 | 身份 | 给项目什么 | 项目给他什么 |
|----|------|-----------|-------------|
| **L1 Starrer** | AI dev · TS 工程师 · HN/reddit 路过者 | 声量、GitHub rank、SEO 权重 | 15 秒能懂的 hero demo |
| **L2 Deployer** | EHR / LegalTech / EdTech / Industrial IDE 的 full-stack dev | Issue、PR、case study、口碑 | 5 分钟能跑通的 quickstart + domain integration guide |
| **L3 Payer** | 不能用 AGPL 的 SaaS 产品、医疗合规软件、企业内部工具 | 商业授权收入 | 稳定性、SLA、法律清晰（contact victor@mymap.ai） |

冷启动阶段所有增长投入都优先服务 L1（README 首屏、Show HN、showcase SVG），L2 的 docs 次之，L3 被动等待询价。

---

## Pipeline Architecture

```
Text DSL ──→ Parser ──→ AST ──→ Layout Engine ──→ LayoutResult ──→ SVG Renderer ──→ SVG string
              │                    │                                    │
              │                    │                                    │
        diagram-specific     diagram-specific                    shared utility
        (hand-written        (genogram: generation-based)        (shared utility
         recursive descent)  (ecomap: radial/polar)               src/core/svg.ts)
                             (pedigree: simplified generation)
                             (phylo: rectangular/slanted/cladogram)
                             (sociogram: circular/force-directed)
                             (timing: row-based trivial)
                             (logic gate: DAG topo-sort layers)
                             (circuit: netlist topology + optional functional groups, automatic placement/routing)
                             (block: fixed L-R + feedback route)
                             (ladder: fixed power-rail per rung)
                             (sld: top-down voltage hierarchy)
                             (entity: tier-based ownership hierarchy)
                             (fishbone: symmetric spine + slanted ribs)
                             (venn: analytic 2-circle / 3-circle triangle / 4-ellipse + Euler containment)
```

每个图表类型实现 `DiagramPlugin` 接口（定义在 `src/core/types.ts`）：
```ts
interface DiagramPlugin {
  type: DiagramType;
  detect(text: string): boolean;          // 能否处理这段文本？
  render(text: string, config?): string;  // 文本 → SVG（内部调用 parse → layout → renderer）
  parse?(text: string): unknown;          // 可选：文本 → AST（供 JSON export 使用）
}
```

**API 入口（`src/core/api.ts`）：**
- `render(text, config?)` → strict SVG string；解析/布局失败时 throw（自动检测图表类型）
- `parse(text, config?)` → strict AST as `unknown`（JSON 序列化 / 自定义渲染）
- `renderPreview(text, config?)` / `render(text, { mode: "preview" })` → 永远返回 SVG；无法渲染时返回可见 diagnostic SVG，避免 preview surface 变空白
- `renderResult(text, config?)` / `parseResult(text, config?)` → 返回 `valid | partial | invalid` 状态和结构化 diagnostics，供 AI/编辑器集成保留错误而不是只靠 throw

**Subpath exports：**
- `schematex/browser` — `renderToElement()` + `renderToContainer()`（需要 DOM）
- `schematex/react` — `<SchematexDiagram dsl="..." />` React 组件（需要 React ≥18）
- `schematex/export` — `svgToPngBlob()` + `downloadBlob()` + `printSvgAsPdf()`（浏览器 Canvas）

---

## Agent authoring guidance

- `getSyntax(type)` returns the compact generation profile from `src/ai/profiles.ts`: one complete copyable pattern plus vocabulary and repair rules. Keep alternative modes out of the same pattern.
- `getSyntax(type, { detail: "reference" })` returns the English website reference from `website/content/docs/*.mdx`, compiled into `src/ai/_generated.ts` by `npm run build:ai`. Editing only this directory's standards documents does not update agent reference text.
- MCP and AI SDK adapters share these tools. After changing DSL semantics, update the profile, website reference and published examples that actually changed, then regenerate AI content. Appearance-only improvements do not require extra DSL settings.
- Validate copyable patterns through the public `validateDsl` path. This catches broken authoring guidance; it does not measure an LLM's first-attempt success rate or visual quality.

---

## Directory Structure

```
schematex/
├── CLAUDE.md                    # CC 开发指令（入口文件）
├── README.md                    # GitHub 公开 README
├── package.json                 # 零 runtime dependency
├── tsconfig.json
├── tsup.config.ts               # 构建配置（ESM + CJS 双格式）
│
├── docs/
│   ├── system/                  # 你现在在看的：架构真相
│   │   ├── 00-OVERVIEW.md           # 本文件
│   │   │
│   │   │  ── Relationship Diagrams ──
│   │   ├── 01-GENOGRAM-STANDARD.md  # McGoldrick 符号标准 + 布局规则
│   │   ├── 02-ECOMAP-STANDARD.md    # Ecomap 标准 + 布局规则
│   │   ├── 03-PEDIGREE-STANDARD.md  # Pedigree chart 标准
│   │   ├── 04-PHYLO-STANDARD.md     # Phylogenetic tree (Newick/NHX)
│   │   ├── 05-SOCIOGRAM-STANDARD.md # Moreno sociometry 标准 + 网络布局
│   │   │
│   │   │  ── Electrical Engineering Diagrams ──
│   │   ├── 06-TIMING-STANDARD.md    # Digital timing diagram (WaveDrom-compat)
│   │   ├── 07-LOGIC-GATE-STANDARD.md    # Logic gates (IEEE 91 ANSI + IEC)
│   │   ├── 08-CIRCUIT-SCHEMATIC-STANDARD.md  # Analog/digital schematics
│   │   ├── 09-BLOCK-DIAGRAM-STANDARD.md  # Control systems block diagrams
│   │   ├── 10-LADDER-LOGIC-STANDARD.md   # PLC ladder logic (IEC 61131-3)
│   │   ├── 11-SINGLE-LINE-STANDARD.md    # Power distribution SLD (IEEE 315)
│   │   ├── 12-ENTITY-STRUCTURE-STANDARD.md  # Corporate / legal / tax ownership
│   │   ├── 13-FISHBONE-STANDARD.md       # Ishikawa cause-and-effect
│   │   ├── 14-FLOWCHART-STANDARD.md      # Sugiyama layered DAG + orthogonal routing
│   │   ├── 15-VENN-STANDARD.md           # Venn / Euler set-theoretic diagrams
│   │   ├── 21-STATE-DIAGRAM-STANDARD.md  # UML 2.5 / Harel statechart
│   │   └── 22-PID-STANDARD.md            # Process & instrumentation (ISA-5.1)
│   ├── impl/                    # 实施计划（CC 自主执行）
│   │   │  ── Relationship Diagrams ──
│   │   ├── 1.0-genogram-parser.md
│   │   ├── 1.1-genogram-symbols.md
│   │   ├── 1.2-genogram-layout.md
│   │   ├── 1.3-genogram-renderer.md
│   │   ├── 1.4-genogram-integration.md
│   │   ├── 2.0-ecomap.md
│   │   ├── 2.1-pedigree.md
│   │   ├── 3.0-integrations.md
│   │   │  ── Electrical Engineering Diagrams ──
│   │   ├── 6.0-timing.md            # Digital timing diagram
│   │   ├── 7.0-logic-gate.md        # Logic gate + DAG layout
│   │   ├── 8.0-circuit-schematic.md # Netlist DSL + semantic groups + component library
│   │   ├── 9.0-block-diagram.md     # Control systems + feedback routing
│   │   ├── 10.0-ladder-logic.md     # PLC ladder + function blocks
│   │   ├── 11.0-single-line.md      # Power SLD + voltage hierarchy
│   │   ├── 12.0-entity-structure.md # Corporate ownership
│   │   └── 13.0-fishbone.md         # Ishikawa cause-and-effect
│   └── issues/                  # 问题追踪
│
├── src/
│   ├── index.ts                 # 公共 API re-export
│   ├── browser.ts               # renderToElement() / renderToContainer() (DOM)
│   ├── react.tsx                # <SchematexDiagram> React 组件
│   ├── export.ts                # svgToPngBlob() / printSvgAsPdf() (Canvas)
│   ├── core/
│   │   ├── api.ts               # render(), parse()
│   │   ├── types.ts             # 所有共享类型（唯一真相源）
│   │   ├── svg.ts               # SVG builder utility
│   │   └── theme.ts             # 统一主题系统（两层架构）
│   └── diagrams/
│       ├── genogram/
│       │   ├── index.ts         # DiagramPlugin 实现
│       │   ├── parser.ts        # 递归下降解析器
│       │   ├── symbols.ts       # McGoldrick SVG 符号
│       │   ├── layout.ts        # Generation-based 布局算法
│       │   └── renderer.ts      # LayoutResult → SVG
│       ├── ecomap/
│       │   ├── index.ts
│       │   ├── parser.ts
│       │   ├── layout.ts        # Radial/polar 布局
│       │   └── renderer.ts
│       ├── pedigree/
│       │   ├── index.ts
│       │   ├── parser.ts        # 复用 genogram ~70%
│       │   ├── layout.ts        # 简化版 genogram layout
│       │   └── renderer.ts
│       ├── phylo/
│       │   ├── index.ts
│       │   ├── parser.ts        # Newick + indent DSL + clade defs
│       │   ├── layout.ts        # Rectangular/slanted/cladogram
│       │   └── renderer.ts      # Branch paths, support dots, scale bar
│       ├── sociogram/
│       │   ├── index.ts
│       │   ├── parser.ts        # Edge operators, groups, config
│       │   ├── layout.ts        # Circular + Fruchterman-Reingold force-directed
│       │   └── renderer.ts      # Valence-colored edges, role nodes, arrows
│       ├── fishbone/
│       │   ├── index.ts
│       │   ├── parser.ts        # Dual-style DSL (structured + compact)
│       │   ├── layout.ts        # Symmetric spine + aligned-header rib placement
│       │   └── renderer.ts      # Mask-based text-gap + category pills
│       ├── venn/
│       │   ├── index.ts
│       │   ├── parser.ts        # 4 DSL modes (declarative / enumeration / region / euler)
│       │   ├── geometry.ts      # Analytic lens area, bisection solver, Monte-Carlo centroid
│       │   ├── layout.ts        # n=2/3/4 + Euler containment
│       │   ├── labels.ts        # Region centroid placement + leader-line fallback
│       │   └── renderer.ts      # mix-blend-mode multiply + semantic SVG
│       └── flowchart/
│           ├── index.ts
│           ├── parser.ts        # Mermaid-like DSL (nodes, edges, subgraphs, classDefs)
│           ├── shapes.ts        # Shape catalog (rect/round/stadium/diamond/parallelogram + M2)
│           ├── layout.ts        # Sugiyama 4-phase: FAS cycle-removal → layering → median → Brandes-Köpf
│           ├── routing.ts       # Manhattan/orthogonal edge routing with dummy nodes
│           └── renderer.ts      # Semantic SVG + clusters + arrowheads
│
├── tests/
│   ├── genogram/
│   ├── ecomap/
│   ├── pedigree/
│   ├── phylo/
│   └── fixtures/                # 测试用例文本文件
│
└── examples/                    # 输出 SVG 示例
```

---

## Hard Constraints

1. **零 runtime dependency** — 无 D3、无 dagre、无外部 parser。手写一切。Bundle 小 + 无供应链风险。
2. **输出必须是有效语义 SVG** — 可访问性（title/desc）、CSS class 可主题化（通过 `src/core/theme.ts` 统一主题系统）、data-* 属性可交互。
3. **Strict TypeScript** — 无 `any`，无未注释的 `as` cast。
4. **按风险补测试** — 先复用现有覆盖；仅对未覆盖的功能错误新增测试。视觉微调用 vision 验收，不新增文案、固定坐标或图标路径快照。
5. **标准合规** — Genogram: McGoldrick 2020, Ecomap: Hartman 1978, Pedigree: genetics standard, Sociogram: Moreno 1934 + Brandes 2011, Timing: WaveDrom + IEEE 1497, Logic Gate: IEEE Std 91-1984/91a + IEC 60617-12, Circuit: IEEE 315/ANSI Y32.2 + IEC 60617, Block: Ogata/Franklin control systems convention, Ladder: IEC 61131-3:2013 + NEMA ICS 1, SLD: IEEE Std 315-1975 + ANSI device numbering, State diagram: UML 2.5 + Harel 1987 statechart, P&ID: ISA-5.1-2009 + ISO 10628-1:2014。

---

## Theme System

`src/core/theme.ts` 实现两层主题架构：

**Layer 1 — BaseTheme（所有图表共用）：** `bg`, `text`, `textMuted`, `stroke`, `strokeMuted`, `fill`, `fillMuted`, `accent`, `positive`, `negative`, `neutral`, `warn`, `palette`

**Layer 2 — Semantic Extensions（按图表族扩展）：**
- `PersonTokens`（genogram/pedigree）：`maleFill`, `femaleFill`, `unknownFill`, `deceasedMark`, `conditionFill`
- `BiologyTokens`（phylo）：`cladeColors`, `supportGood/Medium/Warn/Bad`

**三个内置 preset：** `default`（蓝灰配色）、`monochrome`（黑白/学术/打印）、`dark`（Schematex slate/blue dark palette）

**Resolver functions：**
- `resolveBaseTheme(name)` → 通用图表（ecomap, sociogram）
- `resolvePersonTheme(name)` → Person 图表（pedigree）
- `resolveBiologyTheme(name)` → Biology 图表（phylo）
- `resolveGenogramTheme(name)` → Genogram（支持 alias：`clinical`=monochrome, `colorful`=default, `mono`/`bw`=monochrome）

**CSS custom properties** 通过 `cssCustomProperties(theme)` 注入每个 SVG 的 `<style>` block，消费者可通过 `--schematex-*` 变量覆盖。

---

## Legend System

每种 diagram 的视觉编码（颜色 / 线型 / 形状 / 标记）都对应**领域语义**——genogram 的红色锯齿线 = hostile，ecomap 的双线 = strong tie，entity 的虚线绿色 = distribution。统一的 Legend 系统：

- **Auto-derive**：自动从 AST 派生，只列**实际使用且非教科书级常识**的编码——square=male / circle=female / married 单横线 / parent-child 单竖线等通用约定默认不显示
- **DSL 可改**：`legend: on/off/<position>` · `legend.title:` · `legend.label <key>:` · `legend.hide:` · `legend.item <id>: ...`
- **3 个标准位置**：`bottom-inline`（默认，无边框横向 strip）· `bottom-right`（角落浮动）· `none`
- **共享渲染器** 在 `src/core/legend.ts`，类型在 `src/core/types.ts`（`LegendSpec` / `LegendItem` / `LegendOverrides`）

**已实现**：genogram · ecomap · sociogram · pedigree。**计划中**：entity · fishbone · phylo · timeline · matrix。**按设计无 legend**：timing · logic · circuit · ladder · sld · venn · mindmap（field-standard symbols 自身已足够明确）。

详见 [`LEGEND-SYSTEM.md`](./LEGEND-SYSTEM.md)。

---

## Quality Gates

每次 commit 前 CC 必须确认：
1. `npm run typecheck` → 零错误
2. `npm run test` → 全部通过
3. `npm run lint` → 零警告
4. `npm run build` → 产出有效 dist/
5. 至少渲染 3 个测试用例，目视验证 SVG 输出
