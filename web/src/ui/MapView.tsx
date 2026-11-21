import { useEffect, useRef } from "react";
import { AttributionControl, Map as MLMap, NavigationControl, ScaleControl, setWorkerUrl, type GeoJSONSource, type MapLayerMouseEvent } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// MapLibre v6 locates its worker next to its own module; Vite's pre-bundling moves
// that module, so hand it an explicitly bundled worker URL (works in dev and build).
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";

setWorkerUrl(mapWorkerUrl);
import type { AddedSite, Site } from "../engine/access";
import type { Facility, Meta } from "../engine/data";
import type { Scale, Theme } from "./scales";

const STYLES: Record<Theme, string> = {
  light: "https://tiles.openfreemap.org/styles/positron",
  dark: "https://tiles.openfreemap.org/styles/dark",
};

const INK: Record<Theme, { ink: string; ink2: string; surface: string; fac: string; added: string; muted: string }> = {
  light: { ink: "#0b0b0b", ink2: "#52514e", surface: "#fcfcfb", fac: "#eb6834", added: "#1baf7a", muted: "#898781" },
  dark: { ink: "#f0efec", ink2: "#c3c2b7", surface: "#1a1a19", fac: "#d95926", added: "#199e70", muted: "#898781" },
};

type FC = { type: "FeatureCollection"; features: unknown[] };
const EMPTY: FC = { type: "FeatureCollection", features: [] };

export interface MapViewProps {
  theme: Theme;
  meta: Meta | null;
  hexes: FC | null;
  values: Float32Array | null;
  scale: Scale | null;
  facilities: Facility[];
  closed: Set<string>;
  crossBorder: boolean;
  added: AddedSite[];
  suggestions: Site[];
  route: [number, number][] | null;
  routeEnd: [number, number] | null;
  selectedHex: number | null;
  addMode: boolean;
  onHover: (hex: number | null, x: number, y: number) => void;
  onHexClick: (hex: number | null) => void;
  onFacilityClick: (id: string) => void;
  onAddAt: (lon: number, lat: number) => void;
}

export function MapView(props: MapViewProps) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<MLMap | null>(null);
  const ready = useRef(false);
  const latest = useRef(props);
  latest.current = props;
  const hoverId = useRef<number | null>(null);
  const selId = useRef<number | null>(null);
  const styleTheme = useRef<Theme>(props.theme);

  // ---- data → sources ----------------------------------------------------- //
  const syncAll = () => {
    const m = map.current;
    if (!m || !ready.current) return;
    const p = latest.current;
    (m.getSource("hex") as GeoJSONSource | undefined)?.setData((p.hexes ?? EMPTY) as never);
    (m.getSource("boundary") as GeoJSONSource | undefined)?.setData((p.meta ? { type: "Feature", properties: {}, geometry: p.meta.boundary } : EMPTY) as never);
    syncValues();
    syncScale();
    syncMarkers();
    syncRoute();
  };

  const syncValues = () => {
    const m = map.current;
    const p = latest.current;
    if (!m || !ready.current || !p.values || !p.hexes) return;
    const v = p.values;
    for (let i = 0; i < v.length; i++) m.setFeatureState({ source: "hex", id: i }, { v: Number.isFinite(v[i]) ? v[i] : null });
  };

  const syncScale = () => {
    const m = map.current;
    const p = latest.current;
    if (!m || !ready.current || !p.scale) return;
    m.setPaintProperty("hex-fill", "fill-color", p.scale.expr as never);
  };

  const syncMarkers = () => {
    const m = map.current;
    const p = latest.current;
    if (!m || !ready.current) return;
    (m.getSource("fac") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: p.facilities.map((f) => ({
        type: "Feature",
        properties: { id: f.id, name: f.name, closed: p.closed.has(f.id) ? 1 : 0, out: f.in ? 0 : 1, off: !f.in && !p.crossBorder ? 1 : 0 },
        geometry: { type: "Point", coordinates: [f.lon, f.lat] },
      })),
    } as never);
    (m.getSource("added") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: p.added.map((s) => ({ type: "Feature", properties: { id: s.id }, geometry: { type: "Point", coordinates: [s.lon, s.lat] } })),
    } as never);
    (m.getSource("sugg") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: p.suggestions.map((s, i) => ({ type: "Feature", properties: { n: String(i + 1) }, geometry: { type: "Point", coordinates: [s.lon, s.lat] } })),
    } as never);
  };

  const syncRoute = () => {
    const m = map.current;
    const p = latest.current;
    if (!m || !ready.current) return;
    (m.getSource("route") as GeoJSONSource).setData(
      (p.route && p.route.length > 1
        ? {
            type: "FeatureCollection",
            features: [
              { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: p.route } },
              ...(p.routeEnd ? [{ type: "Feature", properties: { end: 1 }, geometry: { type: "Point", coordinates: p.routeEnd } }] : []),
            ],
          }
        : EMPTY) as never,
    );
  };

  const install = (m: MLMap, theme: Theme) => {
    const c = INK[theme];
    const firstSymbol = m.getStyle().layers.find((l) => l.type === "symbol")?.id;
    m.addSource("hex", { type: "geojson", data: EMPTY as never, promoteId: "i" });
    m.addSource("boundary", { type: "geojson", data: EMPTY as never });
    m.addSource("fac", { type: "geojson", data: EMPTY as never });
    m.addSource("added", { type: "geojson", data: EMPTY as never });
    m.addSource("sugg", { type: "geojson", data: EMPTY as never });
    m.addSource("route", { type: "geojson", data: EMPTY as never });
    m.addLayer(
      { id: "hex-fill", type: "fill", source: "hex", paint: { "fill-color": "rgba(0,0,0,0)", "fill-opacity": theme === "dark" ? 0.78 : 0.8 } },
      firstSymbol,
    );
    // hairline surface-coloured gap between neighbouring cells keeps the grid legible
    m.addLayer(
      { id: "hex-gap", type: "line", source: "hex", paint: { "line-color": c.surface, "line-width": ["interpolate", ["linear"], ["zoom"], 11, 0, 13, 0.5, 16, 1.5], "line-opacity": 0.8 } },
      firstSymbol,
    );
    m.addLayer(
      {
        id: "hex-line",
        type: "line",
        source: "hex",
        paint: {
          "line-color": c.ink,
          "line-width": ["case", ["boolean", ["feature-state", "sel"], false], 2.5, ["boolean", ["feature-state", "hover"], false], 1.5, 0],
        },
      },
      firstSymbol,
    );
    m.addLayer({ id: "boundary-line", type: "line", source: "boundary", paint: { "line-color": c.ink2, "line-width": 1.5, "line-dasharray": [3, 2] } }, firstSymbol);
    m.addLayer({ id: "route-casing", type: "line", source: "route", filter: ["==", ["geometry-type"], "LineString"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.surface, "line-width": 7 } });
    m.addLayer({ id: "route-line", type: "line", source: "route", filter: ["==", ["geometry-type"], "LineString"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.ink, "line-width": 3 } });
    m.addLayer({
      id: "fac-circle",
      type: "circle",
      source: "fac",
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 2.5, 13, 4.5, 16, 7],
        "circle-color": ["case", ["==", ["get", "closed"], 1], c.muted, c.fac],
        "circle-opacity": ["case", ["==", ["get", "off"], 1], 0.25, 1],
        "circle-stroke-color": ["case", ["==", ["get", "closed"], 1], c.ink, c.surface],
        "circle-stroke-width": ["case", ["==", ["get", "closed"], 1], 2, 1.25],
        "circle-stroke-opacity": ["case", ["==", ["get", "off"], 1], 0.25, 1],
      },
    });
    m.addLayer({ id: "route-end", type: "circle", source: "route", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 8, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": c.ink, "circle-stroke-width": 2.5 } });
    m.addLayer({ id: "sugg-ring", type: "circle", source: "sugg", paint: { "circle-radius": 12, "circle-color": c.surface, "circle-stroke-color": c.added, "circle-stroke-width": 3 } });
    m.addLayer({
      id: "sugg-label",
      type: "symbol",
      source: "sugg",
      layout: { "text-field": ["get", "n"], "text-font": ["Noto Sans Bold"], "text-size": 13, "text-allow-overlap": true, "text-ignore-placement": true },
      paint: { "text-color": c.ink },
    });
    m.addLayer({ id: "added-circle", type: "circle", source: "added", paint: { "circle-radius": 8, "circle-color": c.added, "circle-stroke-color": c.surface, "circle-stroke-width": 2.5 } });
  };

  // ---- init ------------------------------------------------------------- //
  useEffect(() => {
    const m = new MLMap({
      container: el.current!,
      style: STYLES[props.theme],
      center: [139.55, 35.65],
      zoom: 12,
      attributionControl: false,
      maxPitch: 0,
      dragRotate: false,
    });
    m.touchZoomRotate.disableRotation();
    m.addControl(new NavigationControl({ showCompass: false }), "top-right");
    m.addControl(new ScaleControl({ unit: "metric" }), "bottom-right");
    m.addControl(new AttributionControl({ compact: true }), "bottom-right");
    map.current = m;
    if (import.meta.env.DEV) (window as unknown as { __map: MLMap }).__map = m;
    m.on("style.load", () => {
      install(m, styleTheme.current);
      ready.current = true;
      hoverId.current = null;
      syncAll();
      if (selId.current !== null) m.setFeatureState({ source: "hex", id: selId.current }, { sel: true });
    });

    const pick = (e: MapLayerMouseEvent | { point: { x: number; y: number } }) =>
      m.queryRenderedFeatures([e.point.x, e.point.y] as never, { layers: ["added-circle", "fac-circle", "hex-fill"] });

    m.on("mousemove", (e) => {
      if (!ready.current) return;
      const feats = pick(e);
      const fac = feats.find((f) => f.layer.id === "fac-circle" || f.layer.id === "added-circle");
      const hex = feats.find((f) => f.layer.id === "hex-fill");
      m.getCanvas().style.cursor = latest.current.addMode ? "crosshair" : fac || hex ? "pointer" : "";
      const id = hex ? (hex.id as number) : null;
      if (id !== hoverId.current) {
        if (hoverId.current !== null) m.setFeatureState({ source: "hex", id: hoverId.current }, { hover: false });
        if (id !== null) m.setFeatureState({ source: "hex", id }, { hover: true });
        hoverId.current = id;
      }
      latest.current.onHover(fac ? null : id, e.point.x, e.point.y);
    });
    m.on("mouseout", () => {
      if (hoverId.current !== null) m.setFeatureState({ source: "hex", id: hoverId.current }, { hover: false });
      hoverId.current = null;
      latest.current.onHover(null, 0, 0);
    });
    m.on("click", (e) => {
      if (!ready.current) return;
      const p = latest.current;
      if (p.addMode) {
        p.onAddAt(e.lngLat.lng, e.lngLat.lat);
        return;
      }
      const feats = pick(e);
      const fac = feats.find((f) => f.layer.id === "fac-circle" || f.layer.id === "added-circle");
      if (fac) {
        p.onFacilityClick(String(fac.properties.id));
        return;
      }
      const hex = feats.find((f) => f.layer.id === "hex-fill");
      p.onHexClick(hex ? (hex.id as number) : null);
    });
    return () => {
      ready.current = false;
      m.remove();
      map.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- theme ---------------------------------------------------------------- //
  useEffect(() => {
    const m = map.current;
    if (!m || styleTheme.current === props.theme) return;
    styleTheme.current = props.theme;
    ready.current = false;
    m.setStyle(STYLES[props.theme]);
  }, [props.theme]);

  // ---- city change: data + camera ------------------------------------------- //
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (ready.current) {
      m.removeFeatureState({ source: "hex" });
      selId.current = null;
      hoverId.current = null;
      syncAll();
    }
    if (props.meta) {
      const [w, s, e, n] = props.meta.view.bounds;
      m.fitBounds(
        [
          [w, s],
          [e, n],
        ],
        { padding: 32, duration: 0 },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.hexes, props.meta]);

  useEffect(syncValues, [props.values]);
  useEffect(syncScale, [props.scale]);
  useEffect(syncMarkers, [props.facilities, props.closed, props.added, props.suggestions, props.crossBorder]);
  useEffect(syncRoute, [props.route, props.routeEnd]);

  useEffect(() => {
    const m = map.current;
    if (!m || !ready.current) return;
    if (selId.current !== null) m.setFeatureState({ source: "hex", id: selId.current }, { sel: false });
    selId.current = props.selectedHex;
    if (props.selectedHex !== null) m.setFeatureState({ source: "hex", id: props.selectedHex }, { sel: true });
  }, [props.selectedHex]);

  useEffect(() => {
    const m = map.current;
    if (m) m.getCanvas().style.cursor = props.addMode ? "crosshair" : "";
  }, [props.addMode]);

  return <div ref={el} className="map" role="region" aria-label="Map of walking access" />;
}
