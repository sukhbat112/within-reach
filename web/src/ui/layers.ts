import type { LayerId } from "../engine/access";

export interface LayerDef {
  id: LayerId;
  label: string;
  describe: (cat: string, T: number) => string;
  caveat: string;
}

export const LAYERS: LayerDef[] = [
  {
    id: "gap",
    label: "Residents beyond reach",
    describe: (c, T) => `How many people in each hexagon live more than ${T} min from the nearest ${c}. Hexagons have equal area, so this doubles as a density of unmet need.`,
    caveat: "Counts depend on the population model. A hexagon with few residents can still be fully cut off — check walking time too.",
  },
  {
    id: "time",
    label: "Walking time",
    describe: (c) => `Average walk to the nearest ${c}, weighted by where people live in the hexagon.`,
    caveat: "Measured along mapped paths. Missing shortcuts make times look longer; private paths you cannot actually use make them look shorter.",
  },
  {
    id: "count",
    label: "Choice within reach",
    describe: (c, T) => `How many ${c} the average resident can reach within ${T} min. One option is access; several mean choice and resilience if one closes.`,
    caveat: "Every site counts as one — a large hospital and a one-doctor clinic weigh the same.",
  },
  {
    id: "sfca",
    label: "Supply per resident (2SFCA)",
    describe: (c, T) => `${c} per 10,000 residents, where each site's capacity is shared by everyone within ${T} min of it. Separates "close" from "close but crowded".`,
    caveat: "Residents of neighbouring cities are not modelled, so sites near the border look less crowded than they are.",
  },
  {
    id: "needs",
    label: "Everyday needs met",
    describe: (_c, T) => `How many of the selected everyday needs are within ${T} min — a transparent "15-minute city" score you can recompose.`,
    caveat: "The score treats every need as equally important. Pick the ones that matter for the question you are asking.",
  },
  {
    id: "robust",
    label: "Robust gaps",
    describe: (_c, T) => `Is a gap real or an artefact of the ${T}-minute line? Each hexagon is re-tested at ${Math.max(1, T - 5)} and ${T + 5} min.`,
    caveat: "Robust gaps are the ones worth acting on. Gaps that vanish with five more minutes are judgement calls, not findings.",
  },
  {
    id: "change",
    label: "Change from what-if",
    describe: () => "Minutes gained or lost per hexagon compared with today, after your proposed sites and closures.",
    caveat: "A proposed site is placed at the nearest street junction and assumed to be open to everyone.",
  },
];

export const DEFAULT_NEEDS: Record<string, string[]> = {
  chofu: ["supermarket", "clinic", "pharmacy", "park", "childcare", "bus_stop"],
  ulaanbaatar: ["supermarket", "clinic", "pharmacy", "school", "childcare", "bus_stop"],
};

export const METHOD_CAVEATS = [
  "This map measures access. It does not explain why a gap exists or whether it is unfair — that needs local knowledge, budgets and residents' voices.",
  "Facilities come from OpenStreetMap. A gap on the map can be a mapping gap: check a place on the ground before drawing conclusions.",
  "Walking speed, the threshold and what counts as a facility are assumptions. They are controls, not constants — change them and see what holds.",
  "Quality, opening hours, price and capacity are not in the data. Two supermarkets 5 minutes away are not equal if one is a luxury store.",
];
