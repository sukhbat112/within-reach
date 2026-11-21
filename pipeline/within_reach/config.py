"""City and facility-category configuration.

A *category* is a set of OSM tag rules. A *city* says where the data comes from, which
boundary is analysed, how many people live there (a control total from an official
source) and which categories make sense locally.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Callable

Tags = dict[str, str]


@dataclass(frozen=True)
class Category:
    id: str
    label: str
    # any (key, values) match → facility; values=None means "any value"
    rules: tuple[tuple[str, frozenset[str] | None], ...]
    # (key, values) that veto a match
    exclude: tuple[tuple[str, frozenset[str] | None], ...] = ()
    name_pattern: str | None = None  # optional regex on name, for unmapped-tag fallbacks
    note: str = ""
    # large sites (parks, campuses) are reachable from their edge, not their centroid
    polygon_access: str = "centroid"  # "centroid" | "boundary"

    def matches(self, tags: Tags) -> bool:
        for k, vals in self.exclude:
            if k in tags and (vals is None or tags[k] in vals):
                return False
        for k, vals in self.rules:
            if k in tags and (vals is None or tags[k] in vals):
                return True
        if self.name_pattern and "name" in tags and re.search(self.name_pattern, tags["name"], re.I):
            return True
        return False


def _f(*vals: str) -> frozenset[str]:
    return frozenset(vals)


CATEGORIES: dict[str, Category] = {
    c.id: c
    for c in [
        Category(
            "clinic",
            "Clinics & hospitals",
            (("amenity", _f("clinic", "doctors", "hospital")), ("healthcare", _f("clinic", "doctor", "hospital", "centre"))),
            exclude=(("healthcare", _f("dentist", "pharmacy", "laboratory", "blood_donation")), ("amenity", _f("dentist", "veterinary"))),
            note="General clinics, family doctors and hospitals. Dentists and veterinarians excluded.",
        ),
        Category(
            "pharmacy",
            "Pharmacies & drugstores",
            (("amenity", _f("pharmacy")), ("healthcare", _f("pharmacy")), ("shop", _f("chemist"))),
            note="Dispensing pharmacies plus drugstores (shop=chemist), which sell most everyday medicine in Japan.",
        ),
        Category(
            "supermarket",
            "Supermarkets",
            (("shop", _f("supermarket")),),
            note="Fresh-food grocery. In Mongolia many small neighbourhood shops (дэлгүүр) are also tagged as supermarkets.",
        ),
        Category(
            "convenience",
            "Convenience stores",
            (("shop", _f("convenience")),),
        ),
        Category(
            "childcare",
            "Kindergartens & nurseries",
            (("amenity", _f("kindergarten", "childcare")),),
            note="保育園・幼稚園 / цэцэрлэг. Capacity is rarely mapped, so every site counts as one.",
            polygon_access="boundary",
        ),
        Category(
            "school",
            "Schools",
            (("amenity", _f("school")),),
            exclude=(("school", _f("driving", "language", "music", "cram")), ("amenity", _f("driving_school", "language_school"))),
            note="Primary and secondary schools. Catchment (学区) rules are not modelled.",
            polygon_access="boundary",
        ),
        Category(
            "park",
            "Parks & playgrounds",
            (("leisure", _f("park", "playground")),),
            note="Public parks and playgrounds, reachable from any point of their edge.",
            polygon_access="boundary",
        ),
        Category(
            "library",
            "Libraries",
            (("amenity", _f("library")),),
        ),
        Category(
            "bus_stop",
            "Bus stops",
            (("highway", _f("bus_stop")),),
            note="A stop existing is not the same as a frequent service — timetables are not modelled.",
        ),
        Category(
            "station",
            "Train stations",
            (("railway", _f("station", "halt")),),
            exclude=(("station", _f("subway_entrance")), ("disused", None), ("abandoned", None)),
        ),
        Category(
            "water",
            "Water kiosks & wells",
            (("amenity", _f("water_point", "drinking_water")), ("man_made", _f("water_well", "water_tap"))),
            name_pattern=r"ус түгээх|худаг",
            note="In ger districts without piped water, households fetch water from kiosks (ус түгээх байр). "
            "OSM coverage of kiosks is known to be very incomplete — treat this layer as a mapping gap, not a service gap.",
        ),
    ]
}


@dataclass(frozen=True)
class BoundaryRef:
    """An OSM administrative relation, matched by tags."""

    tags: dict[str, str]

    def matches(self, tags: Tags) -> bool:
        return all(tags.get(k) == v for k, v in self.tags.items())


@dataclass(frozen=True)
class LevelRules:
    """Default storey counts when building:levels is missing."""

    by_type: dict[str, float]
    default: float
    # footprints above this (m²) without a level tag are assumed to be multi-storey blocks
    large_footprint_m2: float
    large_footprint_levels: float
    # dwelling model: low buildings below this footprint hold one household …
    single_household_max_m2: float = 200.0
    single_household_max_levels: float = 2.0
    # … larger ones hold floor area / typical dwelling size households
    dwelling_m2: float = 60.0
    # untagged ("building=yes") footprints below this are mostly sheds / outbuildings
    outbuilding_max_m2: float = 30.0
    outbuilding_households: float = 0.25
    # share of *untagged* multi-dwelling-sized floor area assumed residential (offices,
    # markets and warehouses are often mapped as plain building=yes)
    untagged_block_share: float = 0.5
    # census household size, used only as a sanity check on the model's output
    reference_household_size: float | None = None
    reference_household_source: str = ""


@dataclass(frozen=True)
class City:
    id: str
    name: str
    local_name: str
    country: str
    pbf_url: str
    pbf_file: str
    control_boundary: BoundaryRef
    control_population: int
    control_population_source: str
    # analysis area: the control boundary, optionally clipped to a window (w, s, e, n)
    analysis_window: tuple[float, float, float, float] | None
    buffer_m: float
    h3_resolution: int
    categories: tuple[str, ...]
    default_category: str
    levels: LevelRules
    default_threshold_min: int = 15
    # coarse window read from the PBF; must contain the whole control boundary
    extract_bbox: tuple[float, float, float, float] = (-180.0, -90.0, 180.0, 90.0)
    caveats: tuple[str, ...] = field(default_factory=tuple)
    walking_presets: tuple[str, ...] = ("adult", "older", "stroller")


CITIES: dict[str, City] = {
    c.id: c
    for c in [
        City(
            id="chofu",
            name="Chōfu",
            local_name="調布市",
            country="Japan",
            pbf_url="https://download.geofabrik.de/asia/japan/kanto/kanto-latest.osm.pbf",
            pbf_file="kanto-latest.osm.pbf",
            control_boundary=BoundaryRef({"boundary": "administrative", "admin_level": "7", "name": "調布市"}),
            control_population=240_359,
            control_population_source="Wikidata Q210667, P1082 (2021-03-01)",
            analysis_window=None,
            extract_bbox=(139.46, 35.60, 139.66, 35.71),
            buffer_m=2000,
            h3_resolution=10,
            categories=("clinic", "pharmacy", "supermarket", "convenience", "childcare", "school", "park", "library", "bus_stop", "station"),
            default_category="clinic",
            default_threshold_min=10,
            levels=LevelRules(
                by_type={"house": 2, "detached": 2, "semidetached_house": 2, "terrace": 2, "apartments": 4, "residential": 3, "dormitory": 3},
                default=2,
                large_footprint_m2=350,
                large_footprint_levels=4,
                single_household_max_m2=180,
                dwelling_m2=60,
                outbuilding_max_m2=30,
                untagged_block_share=0.6,
                reference_household_size=2.0,
                reference_household_source="Chōfu ≈ 2.0 persons per household (2020 census, approx.)",
            ),
            caveats=(
                "Population is modelled from OSM buildings (houses = one household, apartment blocks = floor area ÷ 60 m²) and scaled to the 2021 census total. Mixed-use and office buildings are only partly filtered out.",
                "Facilities in neighbouring cities (Mitaka, Fuchū, Setagaya, Komae, Inagi, Koganei, Sayama) within 2 km are included, so the city edge isn't artificially penalised — toggle it off to see the edge effect.",
                "The Tama River and the Keiō / Odakyū railway lines are real barriers; the network only crosses them where OSM has a bridge, underpass or level crossing.",
            ),
        ),
        City(
            id="ulaanbaatar",
            name="Ulaanbaatar",
            local_name="Улаанбаатар",
            country="Mongolia",
            pbf_url="https://download.geofabrik.de/asia/mongolia/mongolia-latest.osm.pbf",
            pbf_file="mongolia-latest.osm.pbf",
            control_boundary=BoundaryRef({"boundary": "administrative", "admin_level": "4", "name:en": "Ulaanbaatar"}),
            control_population=1_515_593,
            control_population_source="Wikidata Q23430, P1082 (2019)",
            analysis_window=(106.70, 47.84, 107.15, 48.02),
            extract_bbox=(106.2, 47.0, 108.8, 48.5),
            buffer_m=2000,
            h3_resolution=9,
            categories=("clinic", "pharmacy", "supermarket", "childcare", "school", "park", "bus_stop", "water"),
            default_category="childcare",
            default_threshold_min=15,
            levels=LevelRules(
                by_type={"ger": 1, "house": 1, "detached": 1, "hut": 1, "cabin": 1, "baishin": 1, "apartments": 5, "residential": 5, "dormitory": 5},
                default=1,
                large_footprint_m2=400,
                large_footprint_levels=6,
                single_household_max_m2=150,
                single_household_max_levels=2,
                dwelling_m2=70,
                outbuilding_max_m2=40,
                untagged_block_share=0.1,
                reference_household_size=3.5,
                reference_household_source="Mongolia ≈ 3.5 persons per household (2020 census, approx.)",
            ),
            caveats=(
                "Population is modelled from OSM buildings (each ger or small house = one household, apartment blocks = floor area ÷ 70 m²; only 10 % of untagged large buildings counted as housing) and scaled to the 2019 city total. Ger districts are mapped less completely than the centre, so their population is more likely to be under-counted.",
                "Walking time assumes flat ground. Ger districts sit on steep hills and sidewalks are icy for months, so real times are longer — use the winter profile as a rough sensitivity check.",
                "Many unpaved khashaa lanes are missing from OSM; residents beyond the mapped network are connected by straight-line walking to the nearest mapped path.",
                "The analysis window covers the central urban area, not the satellite districts (Nalaikh, Baganuur, Bagakhangai).",
            ),
            walking_presets=("adult", "older", "stroller", "winter"),
        ),
    ]
}

NON_RESIDENTIAL_BUILDINGS = frozenset(
    """commercial industrial retail warehouse office school university college kindergarten hospital
    church cathedral chapel mosque temple shrine monastery religious public civic government
    train_station transportation garage garages carport shed roof parking hotel construction service
    greenhouse farm_auxiliary barn stable cowshed sty stadium sports_hall sports_centre toilets
    kiosk supermarket fire_station bunker bridge storage_tank silo hangar manufacture factory
    gatehouse guardhouse tower water_tower transformer_tower ruins collapsed boathouse pavilion
    grandstand riding_hall gym military utility power substation container ship tent""".split()
)

# tags on a building way that indicate a non-residential use
NON_RESIDENTIAL_KEYS = ("amenity", "shop", "office", "tourism", "healthcare", "craft", "public_transport", "railway", "man_made", "leisure", "industrial", "military", "aeroway")

# landuse polygons in which untyped buildings are assumed not to house residents
NON_RESIDENTIAL_LANDUSE = frozenset(
    "industrial commercial retail railway military cemetery garages construction education religious "
    "institutional depot port quarry landfill brownfield".split()
)

WALKABLE_HIGHWAYS = frozenset(
    """footway path pedestrian steps residential living_street service unclassified track cycleway
    tertiary tertiary_link secondary secondary_link primary primary_link trunk trunk_link road corridor
    bridleway""".split()
)
UNPAVED_SURFACES = frozenset("unpaved dirt earth ground gravel fine_gravel compacted sand grass mud pebblestone".split())

FootFilter = Callable[[Tags], bool]


def is_walkable(tags: Tags) -> bool:
    hw = tags.get("highway")
    if hw not in WALKABLE_HIGHWAYS:
        return False
    foot = tags.get("foot")
    if foot == "no":
        return False
    if tags.get("access") in ("private", "no") and foot not in ("yes", "designated", "permissive"):
        return False
    if tags.get("area") == "yes" and hw != "pedestrian":
        return False
    if hw in ("trunk", "trunk_link") and tags.get("sidewalk") == "no" and foot != "yes":
        return False
    return True


EDGE_STEPS = 1
EDGE_UNPAVED = 2


def edge_flags(tags: Tags) -> int:
    flags = 0
    if tags.get("highway") == "steps":
        flags |= EDGE_STEPS
    surface = tags.get("surface")
    if surface in UNPAVED_SURFACES or (tags.get("highway") == "track" and surface is None):
        flags |= EDGE_UNPAVED
    return flags
