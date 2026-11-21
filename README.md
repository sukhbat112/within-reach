# Within Reach

**Who can walk to what they need — and where should the next one go?**

An open, explainable walking-access explorer built from OpenStreetMap. Pick a facility
(clinics, kindergartens, supermarkets, …) and a time threshold. The map shows who lives
beyond it, how robust each gap is, and where a new site would help the most people. You
can then drop your own proposed sites, or close existing ones, and see the effect instantly.

Two cities ship with the repo:

| | Chōfu 調布市 (Tokyo) | Ulaanbaatar Улаанбаатар |
|---|---|---|
| Residents modelled | 240,359 | ≈1.27 M (central window) |
| Walkable network | 3,661 km, 59 k junctions | 6,369 km, 52 k junctions |
| Hexagons | H3 res 10 (~0.015 km²) | H3 res 9 (~0.1 km²) |
| Categories | 10 | 8 (incl. water kiosks) |

![Chōfu: residents more than 10 minutes' walk from a clinic, with the route from a gap hexagon](docs/chofu.png)

| Ulaanbaatar: kindergarten gaps + 3 suggested sites | What-if: minutes saved after adding them |
|---|---|
| ![Ulaanbaatar kindergartens](docs/ulaanbaatar.png) | ![What-if change map](docs/whatif.png) |

> This is idea **#08 "Where should the city invest?"** from `00.Idea_archive`, built as
> the MVP described there: walking access, H3 grid, a reproducible pipeline, and the
> "if we add a clinic here" what-if simulation. It also includes the honesty features
> the idea called for: a sensitivity/robustness test and a "why this might be misleading"
> box for every layer.

---

## What you can do

- **Ask a question in one sentence:** "Who lives more than *10 min* walk from *clinics*?"
  The headline shows the number of residents, the median and 90th-percentile walk, and a
  cumulative access curve (hover for exact values).
- **Switch the map between seven layers:**
  - **Residents beyond reach:** people per hexagon over the threshold. Hexagons are equal-area, so this is also a density of unmet need.
  - **Walking time:** population-weighted average walk to the nearest site.
  - **Choice within reach:** how many sites are reachable, not just whether one is.
  - **Supply per resident (2SFCA):** two-step floating catchment, where a site's capacity is shared by everyone who can reach it. Separates "close" from "close but crowded".
  - **Everyday needs met:** a "15-minute city" score you compose from the categories you care about.
  - **Robust gaps:** each hexagon re-tested at T−5 and T+5 minutes. A gap that vanishes with five more minutes is a judgement call, not a finding.
  - **Change from what-if:** a diverging map of minutes saved or lost by your plan.
- **Change the assumptions.** Walking profiles: adult 4.8 km/h; older adult 3.6 km/h with stairs ×2; stroller/wheelchair with no stairs at all; and, for Ulaanbaatar, winter ice. A toggle switches off facilities across the border, to show the **edge effect**: border areas look worse when neighbours' clinics are ignored.
- **Click a hexagon** to see the walk from there to every category, and the actual route to the nearest site drawn on the street network.
- **Plan:** place a site (it snaps to the nearest junction), click an orange site to simulate
  closing it, or press **Suggest 3 best sites**. Suggestions use greedy *maximal covering location*,
  with CELF lazy evaluation, over network distance. Every change updates the headline,
  the curve (today vs. plan) and the map, typically in under 100 ms.
- **Share a view.** The URL hash holds the city, category, threshold, layer and profile.

## Some things the data says (and how sure we can be)

- **Chōfu is very walkable for daily needs.** About 0.2 % of residents are more than 15 min from a
  supermarket and 0.7 % are more than 10 min from a bus stop. Gaps are concentrated in specific
  pockets, not spread across the city. At 10 min, ≈11 % (≈25 k people) are beyond a clinic and
  ≈36 % beyond a library.
- **The edge effect is real.** Ignore pharmacies in Mitaka, Fuchū, Setagaya and the other neighbours,
  and Chōfu's share of residents beyond 10 min jumps from 11.9 % to 15.5 %. Analyses clipped to a
  city boundary overstate border gaps.
- **Assumptions matter.** For someone pushing a stroller (3.6 km/h, no stairs), the share beyond
  10 min of a supermarket goes from 9.7 % to 26 %.
- **Ulaanbaatar's kindergarten gap is large, but treat it with care.** About 32 % of modelled
  residents are more than 15 min from a kindergarten *mapped in OSM*, and three well-placed sites would
  bring roughly 50 k more within 15 min. OSM has ~160 kindergartens in the window. The real number
  is higher, so part of this gap is a **mapping gap**. The app says so next to the result.
- **Water kiosks** in ger districts are almost unmapped (≈56 in OSM). That layer is included
  *because* it makes a data gap visible, and it is labelled that way.

## How it works

```
 Geofabrik .osm.pbf ──► pipeline/ (Python, stdlib only) ──► web/public/data/<city>/ ──► browser (Web Worker)
   kanto 525 MB          1. 3-pass PBF reader                 graph.bin     59k nodes      Dijkstra (multi-source,
   mongolia 62 MB        2. walking graph + compression        demand.bin    16–90k pts     bounded), 2SFCA, CELF
                         3. population model (dwellings)       geometry.bin  route lines    max-coverage, H3 binning
                         4. facilities → access points         facilities.json
                         5. binary export + meta.json          meta.json     stats/caveats
```

### Pipeline (`pipeline/within_reach/`)

No third-party packages. It runs on any Python ≥ 3.10.

| Module | What it does |
|---|---|
| `pbf.py` | A minimal **OSM PBF reader** (protobuf wire format + zlib). It streams blocks and skips metadata without decoding it. It reads all of Mongolia in ~45 s. |
| `osm.py` | Three passes: relations (the boundary, multipolygon facilities) → nodes in the extent (stored in sorted arrays, ~16 B/node) → ways. |
| `network.py` | Walkable-way filter (foot/access rules, sidewalk-less trunks); **degree-2 compression**; keeps the largest connected component; flags stairs and unpaved surfaces. Points snap to the **nearest point on an edge** through a grid index, not to the nearest node. |
| `population.py` | **Dasymetric model.** Buildings become dwellings: a ger or small house is 1 household, sheds count 0.25, apartment blocks count floor area ÷ typical flat size, and untagged big buildings are only partly residential. The total is scaled to an official figure (Wikidata census figures). It reports the implied **persons per dwelling vs. the census household size** as a sanity check. |
| `facilities.py` | Tag rules per category. Large sites (parks, campuses) get several **boundary access points**. Nodes inside a mapped outline of the same type and same-name duplicates are merged, including the two directions of a bus stop. |
| `build.py` | Orchestration. The slow PBF stage is **cached** and keyed on the extract and the rules, so model tweaks rerun in well under a minute instead of several. |

```bash
cd pipeline
python -m within_reach cities                    # list configured cities
python -m within_reach build --download          # fetch extracts from Geofabrik and build all cities
python -m within_reach build chofu               # rebuild one city (uses the cached extract)
python -m unittest discover -s tests -v          # unit tests (incl. a PBF round-trip with a tiny encoder)
```

A new city is one `City(...)` entry in `config.py`: the extract URL, the boundary relation tags, a
population total and its source, the categories, and building defaults.

### Web app (`web/`)

Vite + React + TypeScript, MapLibre GL v6 (OpenFreeMap basemap), h3-js. The **analysis engine is
plain TypeScript in a Web Worker** (`src/engine/`):

- `router.ts`: Dijkstra on typed arrays with a lazy binary heap. A generation counter makes each run O(visited) instead of O(n).
- `access.ts`: nearest-facility distances, with a same-street-segment shortcut and partial-edge distances on both ends. Also bounded per-facility reach, which feeds the counts and 2SFCA; H3 aggregation; robustness classes; what-if diffs; route reconstruction; and the greedy max-coverage site search.

| | Chōfu | Ulaanbaatar |
|---|---|---|
| Load + index | ~110 ms | ~200 ms |
| Any layer | 2–100 ms | 10–90 ms |
| Suggest 3 sites | ~180 ms | ~100 ms |

```bash
cd web
npm install
npm run dev        # http://localhost:5173
npm test           # engine unit tests + a smoke test on the real payloads
npm run build      # static site in dist/ (base "./", deployable anywhere)
```

<img src="docs/robust.png" alt="Robust gaps for libraries in Chōfu, older-adult walking profile" width="49%"> <img src="docs/mobile.png" alt="Phone layout" width="24%">

## Why this might be misleading

The app repeats this in context. Here it is in one place:

- **Access, not cause or fairness.** A gap shows *where*, not *why*. It does not show whether a gap is unjust or what fixing it would cost.
- **OSM completeness varies.** A hole in the map can be a hole in the data, especially for clinics and kindergartens in Ulaanbaatar. The data panel lists facility counts per 10 k residents so thin layers are easy to spot.
- **The population is modelled.** It comes from building footprints, scaled to an official total. The model finds ~35–40 % more dwellings than the census household size implies, in both cities. Trust the pattern more than the absolute counts.
- **Walking is flat and dry.** Ulaanbaatar's ger districts are steep and icy for months. The winter profile is a crude sensitivity check, not a model of terrain (see next steps).
- **Every site counts as one.** A hospital and a one-doctor clinic weigh the same. Capacity, opening hours, quality and price are not in the data.
- **Neighbours' residents are not modelled.** In 2SFCA, sites near the border look less crowded than they are.

## Next steps

- **Hills:** use a DEM (Copernicus / SRTM) with Tobler's hiking function. This matters a lot for UB's ger districts.
- **Transit:** use GTFS (r5py-style). The "bus stop exists" layer becomes "a frequent bus within 10 min".
- **Better population:** e-Stat 250 m mesh census for Japan; khoroo-level totals from 1212.mn for UB.
- **Need-weighted gaps:** overlay the elderly or children share and add a need × access quadrant.
- **Capacity-aware 2SFCA:** kindergarten seats and clinic doctors where they are published.

## Data & licences

- Map data © OpenStreetMap contributors, ODbL 1.0, via Geofabrik extracts. The payloads in `web/public/data/` are derived databases under the same licence.
- Basemap tiles: OpenFreeMap / OpenMapTiles.
- Population totals: Wikidata (CC0). Chōfu Q210667 P1082 (2021-03-01, 240,359); Ulaanbaatar Q23430 P1082 (2019, 1,515,593).
