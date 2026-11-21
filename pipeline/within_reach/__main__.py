"""CLI:  python -m within_reach build chofu ulaanbaatar [--download]"""

from __future__ import annotations

import argparse
import os
import sys

from .build import build_city
from .config import CITIES

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CACHE = os.path.normpath(os.path.join(HERE, "..", "cache"))
DEFAULT_OUT = os.path.normpath(os.path.join(HERE, "..", "..", "web", "public", "data"))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="within_reach", description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build", help="build the browser payload for one or more cities")
    b.add_argument("cities", nargs="*", default=list(CITIES), help=f"any of: {', '.join(CITIES)} (default: all)")
    b.add_argument("--download", action="store_true", help="fetch missing .osm.pbf extracts from Geofabrik")
    b.add_argument("--cache", default=DEFAULT_CACHE, help="where .osm.pbf extracts live")
    b.add_argument("--out", default=DEFAULT_OUT, help="payload root (one folder per city)")
    sub.add_parser("cities", help="list configured cities")
    args = ap.parse_args(argv)

    if args.cmd == "cities":
        for c in CITIES.values():
            print(f"{c.id:12} {c.name} ({c.country}) — {len(c.categories)} categories, source {c.pbf_url}")
        return 0
    unknown = [c for c in args.cities if c not in CITIES]
    if unknown:
        ap.error(f"unknown city: {', '.join(unknown)}")
    for cid in args.cities:
        build_city(cid, args.cache, args.out, allow_download=args.download, log=lambda m: print(m, flush=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
