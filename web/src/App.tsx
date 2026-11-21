import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AddedSite, ComputeResult, Edits, LayerId, Params, Site } from "./engine/access";
import type { Facility, Meta } from "./engine/data";
import { PROFILES } from "./engine/profiles";
import { EngineClient } from "./workerClient";
import { AccessCurve } from "./ui/AccessCurve";
import { DEFAULT_NEEDS, LAYERS, METHOD_CAVEATS } from "./ui/layers";
import { MapView } from "./ui/MapView";
import { makeScale, type Theme } from "./ui/scales";

type FC = { type: "FeatureCollection"; features: { properties: { i: number; pop: number } }[] };
interface Loaded {
  meta: Meta;
  hexes: FC;
  facilities: Record<string, Facility[]>;
}
interface Detail {
  hex: string;
  pop: number;
  rows: { id: string; label: string; minutes: number; within: number }[];
}
type RouteRes = { unreachable: true; minutes: number; coords: []; facility: string } | { unreachable: false; minutes: number; coords: [number, number][]; facility: string; lon: number; lat: number } | null;

const CITIES = [
  { id: "chofu", name: "Chōfu", local: "調布市", country: "Tokyo, Japan" },
  { id: "ulaanbaatar", name: "Ulaanbaatar", local: "Улаанбаатар", country: "Mongolia" },
];
const THRESHOLDS = [5, 10, 15, 20, 25, 30];
const SINGULAR: Record<string, string> = {
  clinic: "clinic",
  pharmacy: "pharmacy",
  supermarket: "supermarket",
  convenience: "convenience store",
  childcare: "kindergarten",
  school: "school",
  park: "park",
  library: "library",
  bus_stop: "bus stop",
  station: "station",
  water: "water kiosk",
};
const engine = new EngineClient();

// ---- formatting ----------------------------------------------------------- //
const nf = new Intl.NumberFormat("en-US");
const fmtPeople = (v: number) => (v >= 100 ? nf.format(Math.round(v / 10) * 10) : nf.format(Math.round(v)));
const fmtPct = (v: number) => (v === 0 ? "0%" : v < 0.001 ? "<0.1%" : `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`);
const fmtMin = (v: number) => (!Number.isFinite(v) ? "no path" : v < 10 ? v.toFixed(1) : Math.round(v).toString());

// ---- permalink ------------------------------------------------------------- //
function readHash(): Record<string, string> {
  const out: Record<string, string> = {};
  new URLSearchParams(location.hash.slice(1)).forEach((v, k) => (out[k] = v));
  return out;
}

function systemTheme(): Theme {
  try {
    const saved = localStorage.getItem("within-reach:theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    /* storage can be unavailable (private mode) — fall back to the OS setting */
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export default function App() {
  const initial = useRef(readHash());
  const [theme, setTheme] = useState<Theme>(() => (initial.current.theme as Theme) || systemTheme());
  const [city, setCity] = useState(() => (CITIES.some((c) => c.id === initial.current.city) ? initial.current.city : "chofu"));
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [params, setParams] = useState<Params | null>(null);
  const [layer, setLayer] = useState<LayerId>(() => (LAYERS.some((l) => l.id === initial.current.layer) ? (initial.current.layer as LayerId) : "gap"));
  const [result, setResult] = useState<ComputeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [hover, setHover] = useState<{ h: number; x: number; y: number } | null>(null);
  const [selHex, setSelHex] = useState<number | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [route, setRoute] = useState<RouteRes>(null);
  const [addMode, setAddMode] = useState(false);
  const [suggestions, setSuggestions] = useState<Site[]>([]);
  const [suggesting, setSuggesting] = useState<number | null>(null);
  const [selFac, setSelFac] = useState<string | null>(null);
  const computeSeq = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const toggleTheme = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    try {
      localStorage.setItem("within-reach:theme", next);
    } catch {
      /* ignore */
    }
  };

  // ---- load city ------------------------------------------------------------ //
  useEffect(() => {
    let alive = true;
    setData(null);
    setResult(null);
    setSelHex(null);
    setDetail(null);
    setRoute(null);
    setSuggestions([]);
    setSelFac(null);
    setAddMode(false);
    setError(null);
    engine
      .call<Loaded | null>({ type: "load", base: document.baseURI, city })
      .then((d) => {
        if (!alive || !d) return;
        const h = initial.current;
        const sameCity = h.city === city;
        const cats = d.meta.categories.map((c) => c.id);
        const cat = sameCity && cats.includes(h.cat) ? h.cat : d.meta.defaultCategory;
        const T = sameCity && THRESHOLDS.includes(Number(h.t)) ? Number(h.t) : (d.meta.defaultThreshold ?? 15);
        const profile = sameCity && d.meta.walkingPresets.includes(h.profile) ? h.profile : "adult";
        setParams({ cat, T, profile, crossBorder: !(sameCity && h.xb === "0"), edits: {}, needs: (DEFAULT_NEEDS[city] ?? cats.slice(0, 5)).filter((c) => cats.includes(c)) });
        setData(d);
      })
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [city]);

  // ---- permalink ------------------------------------------------------------ //
  useEffect(() => {
    if (!params) return;
    const q = new URLSearchParams({ city, cat: params.cat, t: String(params.T), layer, profile: params.profile });
    if (!params.crossBorder) q.set("xb", "0");
    history.replaceState(null, "", `#${q.toString()}`);
  }, [city, params, layer]);

  // ---- compute ---------------------------------------------------------------- //
  useEffect(() => {
    if (!data || !params) return;
    const seq = ++computeSeq.current;
    setBusy(true);
    const t = setTimeout(() => {
      engine
        .call<ComputeResult>({ type: "compute", params, layer })
        .then((r) => {
          if (seq === computeSeq.current) {
            setResult(r);
            setBusy(false);
          }
        })
        .catch((e: Error) => setError(e.message));
    }, 30);
    return () => clearTimeout(t);
  }, [data, params, layer]);

  // ---- hex detail + route ----------------------------------------------------- //
  useEffect(() => {
    if (!data || !params || selHex === null) {
      setDetail(null);
      setRoute(null);
      return;
    }
    let alive = true;
    engine.call<Detail>({ type: "detail", params, hex: selHex }).then((d) => alive && setDetail(d));
    engine.call<RouteRes>({ type: "route", params, hex: selHex }).then((r) => alive && setRoute(r));
    return () => {
      alive = false;
    };
  }, [data, params, selHex]);

  // suggestions go stale as soon as the question changes
  const editsKey = params ? JSON.stringify(params.edits[params.cat] ?? null) : "";
  useEffect(() => setSuggestions([]), [params?.cat, params?.T, params?.profile, params?.crossBorder, editsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- derived --------------------------------------------------------------- //
  const meta = data?.meta ?? null;
  const catMeta = meta?.categories.find((c) => c.id === params?.cat);
  const catLabel = catMeta?.label ?? "";
  const catLower = catLabel.toLowerCase();
  const one = (params && SINGULAR[params.cat]) || catLower;
  const edits: Edits = (params && params.edits[params.cat]) || { added: [], closed: [] };
  const closedSet = useMemo(() => new Set(edits.closed), [edits.closed]);
  const hasEdits = edits.added.length > 0 || edits.closed.length > 0;
  const scale = useMemo(
    () => (result && params ? makeScale(result.layer, result.values, params.T, theme, catLabel, params.needs.length) : null),
    [result, params, theme, catLabel],
  );
  const facilities = (params && data?.facilities[params.cat]) || [];
  const layerDef = LAYERS.find((l) => l.id === layer)!;

  const update = useCallback((patch: Partial<Params>) => setParams((p) => (p ? { ...p, ...patch } : p)), []);
  const setEdits = useCallback(
    (fn: (e: Edits) => Edits) =>
      setParams((p) => {
        if (!p) return p;
        const cur = p.edits[p.cat] ?? { added: [], closed: [] };
        return { ...p, edits: { ...p.edits, [p.cat]: fn(cur) } };
      }),
    [],
  );

  const addAt = useCallback(
    async (lon: number, lat: number) => {
      const s = await engine.call<{ node: number; lon: number; lat: number; dist: number }>({ type: "snap", lon, lat });
      const site: AddedSite = { id: `new-${Date.now().toString(36)}`, node: s.node, lon: s.lon, lat: s.lat };
      setEdits((e) => ({ ...e, added: [...e.added, site] }));
      setAddMode(false);
      if (layer === "gap" || layer === "time") setLayer("change");
    },
    [setEdits, layer],
  );

  const runSuggest = async () => {
    if (!params) return;
    setSuggesting(0);
    try {
      const sites = await engine.call<Site[]>({ type: "suggest", params, k: 3 }, (p) => setSuggesting(p));
      setSuggestions(sites);
    } finally {
      setSuggesting(null);
    }
  };

  const adopt = (sites: Site[]) => {
    setEdits((e) => ({ ...e, added: [...e.added, ...sites.map((s, i) => ({ id: `sug-${Date.now().toString(36)}-${i}`, node: s.node, lon: s.lon, lat: s.lat }))] }));
    setSuggestions([]);
    setLayer("change");
  };

  const facById = useMemo(() => new Map(facilities.map((f) => [f.id, f])), [facilities]);
  const selFacility = selFac ? facById.get(selFac) : undefined;
  const selAdded = selFac ? edits.added.find((a) => a.id === selFac) : undefined;

  // ---- render ----------------------------------------------------------------- //
  const s = result?.summary;
  const hoverPop = hover && data ? data.hexes.features[hover.h]?.properties.pop : 0;
  const hoverVal = hover && result ? result.values[hover.h] : NaN;

  return (
    <div className="app">
      <aside className="panel" aria-label="Controls and results">
        <header className="brand">
          <div>
            <h1>Within Reach</h1>
            <p className="sub">Who can walk to what they need — and where the next one should go.</p>
          </div>
          <button className="icon-btn" onClick={toggleTheme} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`} title="Toggle theme">
            {theme === "dark" ? "☀" : "☾"}
          </button>
        </header>

        <nav className="cities" aria-label="City">
          {CITIES.map((c) => (
            <button key={c.id} className={c.id === city ? "city on" : "city"} onClick={() => setCity(c.id)} aria-pressed={c.id === city}>
              <strong>{c.name}</strong>
              <span>
                {c.local} · {c.country}
              </span>
            </button>
          ))}
        </nav>

        {error && <div className="error">Could not load data: {error}</div>}
        {!data || !params ? (
          <div className="loading">Loading street network and population model…</div>
        ) : (
          <>
            <section className="card question">
              <p className="ask">
                Who lives more than
                <select value={params.T} onChange={(e) => update({ T: Number(e.target.value) })} aria-label="Threshold in minutes">
                  {THRESHOLDS.map((t) => (
                    <option key={t} value={t}>
                      {t} min
                    </option>
                  ))}
                </select>
                walk from
                <select value={params.cat} onChange={(e) => update({ cat: e.target.value })} aria-label="Facility type">
                  {meta!.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label.toLowerCase()}
                    </option>
                  ))}
                </select>
                ?
              </p>
              <input
                type="range"
                min={5}
                max={30}
                step={5}
                value={params.T}
                onChange={(e) => update({ T: Number(e.target.value) })}
                aria-label="Threshold slider"
                list="t-ticks"
              />
              <datalist id="t-ticks">
                {THRESHOLDS.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
              {catMeta?.note && <p className="note">{catMeta.note}</p>}
            </section>

            {s && (
              <section className={busy ? "card headline busy" : "card headline"} aria-live="polite">
                <div className="hero">
                  <span className="hero-num">{fmtPeople(s.beyond)}</span>
                  <span className="hero-unit">residents · {fmtPct(s.beyond / s.pop)}</span>
                </div>
                <p className="hero-text">
                  live more than {params.T} minutes' walk from the nearest {one}
                  {s.unreachable > 0 ? ` (${fmtPeople(s.unreachable)} have no step-free path)` : ""}.
                </p>
                <dl className="stats">
                  <div>
                    <dt>Median walk</dt>
                    <dd>{fmtMin(s.median)} min</dd>
                  </div>
                  <div>
                    <dt>90% within</dt>
                    <dd>{fmtMin(s.p90)} min</dd>
                  </div>
                  <div>
                    <dt>Sites mapped</dt>
                    <dd>
                      {catMeta!.inside}
                      {params.crossBorder && catMeta!.buffer > 0 && <small> +{catMeta!.buffer} nearby</small>}
                    </dd>
                  </div>
                </dl>
                {result?.delta && (
                  <p className="delta">
                    <strong>What-if:</strong> {fmtPeople(result.delta.gained)} more residents within {params.T} min
                    {result.delta.lost > 0 && <>, {fmtPeople(result.delta.lost)} lose access</>}. Average walk {result.delta.meanBefore.toFixed(1)} → {result.delta.meanAfter.toFixed(1)} min.
                  </p>
                )}
                <AccessCurve summary={s} baseline={result?.baseline} T={params.T} catLabel={catLabel} />
              </section>
            )}

            <section className="card">
              <h2>Map shows</h2>
              <div className="layers" role="radiogroup" aria-label="Map layer">
                {LAYERS.map((l) => {
                  const disabled = l.id === "change" && !hasEdits;
                  return (
                    <button
                      key={l.id}
                      role="radio"
                      aria-checked={layer === l.id}
                      className={layer === l.id ? "layer on" : "layer"}
                      disabled={disabled}
                      title={disabled ? "Add or close a site first" : undefined}
                      onClick={() => setLayer(l.id)}
                    >
                      {l.label}
                    </button>
                  );
                })}
              </div>
              <p className="layer-desc">{layerDef.describe(catLower, params.T)}</p>
              <p className="caveat">
                <span aria-hidden>⚠</span> {layerDef.caveat}
              </p>
              {layer === "needs" && (
                <div className="chips" aria-label="Everyday needs">
                  {meta!.categories.map((c) => {
                    const on = params.needs.includes(c.id);
                    return (
                      <button
                        key={c.id}
                        className={on ? "chip on" : "chip"}
                        aria-pressed={on}
                        onClick={() => update({ needs: on ? params.needs.filter((x) => x !== c.id) : [...params.needs, c.id] })}
                      >
                        {c.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="card">
              <h2>Assumptions</h2>
              <div className="chips" role="radiogroup" aria-label="Walking profile">
                {meta!.walkingPresets.map((id) => {
                  const p = PROFILES[id];
                  return (
                    <button key={id} role="radio" aria-checked={params.profile === id} className={params.profile === id ? "chip on" : "chip"} onClick={() => update({ profile: id })}>
                      {p.label}
                      <small>{p.detail}</small>
                    </button>
                  );
                })}
              </div>
              <label className="toggle">
                <input type="checkbox" checked={params.crossBorder} onChange={(e) => update({ crossBorder: e.target.checked })} />
                <span>
                  Count sites just outside the {meta!.city.id === "ulaanbaatar" ? "study area" : "city border"}
                  <small>Turn off to see the edge effect: border areas look worse when neighbours' facilities are ignored.</small>
                </span>
              </label>
            </section>

            <section className="card">
              <h2>What if…</h2>
              <div className="actions">
                <button className={addMode ? "btn primary on" : "btn primary"} onClick={() => setAddMode(!addMode)} aria-pressed={addMode}>
                  {addMode ? "Click the map to place it" : `＋ Place a ${one.replace(/ & .*/, "")}`}
                </button>
                <button className="btn" onClick={runSuggest} disabled={suggesting !== null}>
                  {suggesting !== null ? `Searching… ${Math.round(suggesting * 100)}%` : "✦ Suggest 3 best sites"}
                </button>
              </div>
              <p className="hint">Click any orange site to simulate closing it. Suggestions maximise the number of residents brought within {params.T} min (greedy maximal covering).</p>
              {suggestions.length > 0 && (
                <div className="suggest">
                  <ol>
                    {suggestions.map((x, i) => (
                      <li key={i}>
                        <span className="badge">{i + 1}</span> +{fmtPeople(x.gain)} residents within {params.T} min
                        <button className="link" onClick={() => adopt([x])}>
                          add
                        </button>
                      </li>
                    ))}
                  </ol>
                  <button className="btn small" onClick={() => adopt(suggestions)}>
                    Add all to plan
                  </button>
                </div>
              )}
              {suggestions.length === 0 && suggesting === null && result && result.summary.beyond < 1 && <p className="hint">Everyone is already within {params.T} min — nothing to suggest.</p>}
              {hasEdits && (
                <div className="plan">
                  <h3>Your plan for {catLower}</h3>
                  <ul>
                    {edits.added.map((a, i) => (
                      <li key={a.id}>
                        <span className="dot new" /> Proposed site {i + 1}
                        <button className="link" onClick={() => setEdits((e) => ({ ...e, added: e.added.filter((x) => x.id !== a.id) }))}>
                          remove
                        </button>
                      </li>
                    ))}
                    {edits.closed.map((id) => (
                      <li key={id}>
                        <span className="dot closed" /> Closed: {facById.get(id)?.name || "unnamed site"}
                        <button className="link" onClick={() => setEdits((e) => ({ ...e, closed: e.closed.filter((x) => x !== id) }))}>
                          reopen
                        </button>
                      </li>
                    ))}
                  </ul>
                  <button className="link" onClick={() => setEdits(() => ({ added: [], closed: [] }))}>
                    Reset plan
                  </button>
                </div>
              )}
            </section>

            <details className="card data">
              <summary>
                <h2>Data, method &amp; why this might be misleading</h2>
              </summary>
              <h3>Read with care</h3>
              <ul className="caveats">
                {[...meta!.caveats, ...METHOD_CAVEATS].map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
              <h3>Population model check</h3>
              <p>
                {nf.format(meta!.population.analysis_population)} residents modelled from {nf.format(meta!.population.buildings_residential_in_analysis)} residential buildings, scaled to{" "}
                {nf.format(meta!.population.control_population)} ({meta!.population.source}). The model implies <strong>{meta!.population.persons_per_dwelling}</strong> people per dwelling vs{" "}
                <strong>{meta!.population.reference_household_size}</strong> in the census — {meta!.population.persons_per_dwelling < (meta!.population.reference_household_size ?? 0) * 0.8 ? "it finds more dwellings than exist, so treat absolute counts as approximate and focus on the pattern." : "close enough to trust the pattern."}
              </p>
              <h3>Facilities in OpenStreetMap</h3>
              <table className="counts">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Inside</th>
                    <th>Nearby</th>
                    <th>per 10k</th>
                  </tr>
                </thead>
                <tbody>
                  {meta!.categories.map((c) => (
                    <tr key={c.id}>
                      <td>{c.label}</td>
                      <td>{c.inside}</td>
                      <td>{c.buffer}</td>
                      <td>{((c.inside / meta!.population.analysis_population) * 10000).toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <h3>Network</h3>
              <p>
                {nf.format(meta!.graph.km)} km of walkable streets and paths, {nf.format(meta!.graph.nodes)} junctions. Buildings sit a median {meta!.population.snap_distance_m.p50} m from the nearest mapped path
                (90th percentile {meta!.population.snap_distance_m.p90} m). OSM data as of {meta!.osmTimestamp?.slice(0, 10)} · {meta!.source.license}.
              </p>
            </details>
            <footer className="foot">
              Built from OpenStreetMap with a dependency-free Python pipeline; routing runs in your browser. Hexagons: H3 resolution {meta!.h3Resolution}.
            </footer>
          </>
        )}
      </aside>

      <main className="stage">
        <MapView
          theme={theme}
          meta={meta}
          hexes={data?.hexes ?? null}
          values={result?.values ?? null}
          scale={scale}
          facilities={facilities}
          closed={closedSet}
          crossBorder={params?.crossBorder ?? true}
          added={edits.added}
          suggestions={suggestions}
          route={route && !route.unreachable ? route.coords : null}
          routeEnd={route && !route.unreachable ? [route.lon, route.lat] : null}
          selectedHex={selHex}
          addMode={addMode}
          onHover={(h, x, y) => setHover(h === null ? null : { h, x, y })}
          onHexClick={(h) => {
            setSelFac(null);
            setSelHex(h);
          }}
          onFacilityClick={(id) => {
            setSelHex(null);
            setSelFac(id);
          }}
          onAddAt={addAt}
        />

        {scale && (
          <div className="legend" aria-label="Legend">
            <div className="legend-title">{scale.title}</div>
            {scale.note && <div className="legend-note">{scale.note}</div>}
            <ul>
              {scale.legend.map((it, i) => (
                <li key={i}>
                  <i style={{ background: it.color }} />
                  {it.label}
                </li>
              ))}
            </ul>
            <div className="legend-keys">
              <span>
                <i className="dot fac" /> {catLabel}
              </span>
              {edits.added.length > 0 && (
                <span>
                  <i className="dot new" /> proposed
                </span>
              )}
            </div>
          </div>
        )}

        {hover && hoverPop > 0 && (
          <div className="tip map-tip" style={{ left: hover.x + 14, top: hover.y + 14 }}>
            <strong>{formatValue(layer, hoverVal, params?.T ?? 15)}</strong>
            <span>{fmtPeople(hoverPop)} residents in this hexagon</span>
            <span className="muted">click for details</span>
          </div>
        )}

        {addMode && <div className="banner">Click on the map to place a proposed {one}. It snaps to the nearest street. Esc to cancel.</div>}

        {detail && params && (
          <div className="hexcard" role="dialog" aria-label="Hexagon details">
            <button className="close" onClick={() => setSelHex(null)} aria-label="Close">
              ×
            </button>
            <h3>{fmtPeople(detail.pop)} residents here</h3>
            {route && (
              <p className="route">
                {route.unreachable ? (
                  <>No path to a {one} with this profile.</>
                ) : (
                  <>
                    Nearest {one}: <strong>{route.facility}</strong>, {fmtMin(route.minutes)} min walk — route on the map.
                  </>
                )}
              </p>
            )}
            <ul className="bars">
              {[...detail.rows]
                .sort((a, b) => a.minutes - b.minutes)
                .map((r) => {
                  const max = params.T * 2;
                  return (
                    <li key={r.id} className={r.id === params.cat ? "cur" : ""}>
                      <span className="bl">{r.label}</span>
                      <span className="bt">
                        <i className={r.minutes <= params.T ? "in" : "out"} style={{ width: `${(Math.min(r.minutes, max) / max) * 100}%` }} />
                        <b style={{ left: "50%" }} />
                      </span>
                      <span className="bv">{fmtMin(r.minutes)}</span>
                    </li>
                  );
                })}
            </ul>
            <p className="muted small">Average walk in minutes; the tick marks {params.T} min.</p>
          </div>
        )}

        {(selFacility || selAdded) && params && (
          <div className="hexcard faccard" role="dialog" aria-label="Site">
            <button className="close" onClick={() => setSelFac(null)} aria-label="Close">
              ×
            </button>
            {selFacility ? (
              <>
                <h3>{selFacility.name || `Unnamed ${one}`}</h3>
                <p className="muted small">
                  {catLabel} · {selFacility.in ? "inside the study area" : "just outside the study area"} · OSM {selFacility.id}
                </p>
                <button
                  className="btn small"
                  onClick={() => {
                    const id = selFacility.id;
                    setEdits((e) => ({ ...e, closed: e.closed.includes(id) ? e.closed.filter((x) => x !== id) : [...e.closed, id] }));
                    if (!closedSet.has(id)) setLayer("change");
                  }}
                >
                  {closedSet.has(selFacility.id) ? "Reopen" : "Simulate closing it"}
                </button>
              </>
            ) : (
              <>
                <h3>Proposed site</h3>
                <button
                  className="btn small"
                  onClick={() => {
                    setEdits((e) => ({ ...e, added: e.added.filter((x) => x.id !== selAdded!.id) }));
                    setSelFac(null);
                  }}
                >
                  Remove
                </button>
              </>
            )}
          </div>
        )}
        <KeyHandler onEscape={() => (addMode ? setAddMode(false) : (setSelHex(null), setSelFac(null)))} />
      </main>
    </div>
  );
}

function formatValue(layer: LayerId, v: number, T: number): string {
  if (!Number.isFinite(v)) return "—";
  switch (layer) {
    case "gap":
      return `${fmtPeople(v)} beyond ${T} min`;
    case "time":
      return `${fmtMin(v)} min average walk`;
    case "count":
      return `${v.toFixed(1)} within ${T} min`;
    case "sfca":
      return `${v.toFixed(2)} per 10k residents`;
    case "needs":
      return `${v.toFixed(1)} needs met`;
    case "robust":
      return ["covered", "gap only if strict", `gap at ${T} min`, "robust gap"][v] ?? "—";
    case "change":
      return Math.abs(v) < 0.05 ? "no change" : `${v < 0 ? "−" : "+"}${Math.abs(v).toFixed(1)} min average walk`;
  }
}

function KeyHandler({ onEscape }: { onEscape: () => void }) {
  const ref = useRef(onEscape);
  ref.current = onEscape;
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && ref.current();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
  return null;
}
