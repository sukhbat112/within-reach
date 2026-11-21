"""Minimal, dependency-free reader for OpenStreetMap .osm.pbf files.

Only what the pipeline needs: dense/plain nodes, ways and relations with tags.
Metadata (versions, timestamps, users) is skipped without being decoded.

Format reference: https://wiki.openstreetmap.org/wiki/PBF_Format

The reader is a generator over "blocks" so callers can make several cheap passes
(relations → ways → nodes) and keep only what they need in memory.
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass, field
from typing import BinaryIO, Callable, Iterator


# --------------------------------------------------------------------------- #
# protobuf wire-format primitives
# --------------------------------------------------------------------------- #

def _varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if b < 0x80:
            return result, pos
        shift += 7


def _fields(buf: bytes, start: int = 0, end: int | None = None) -> Iterator[tuple[int, int, object]]:
    """Yield (field_number, wire_type, value). Length-delimited values are (start, end) slices."""
    pos = start
    end = len(buf) if end is None else end
    while pos < end:
        key, pos = _varint(buf, pos)
        fnum, wtype = key >> 3, key & 7
        if wtype == 0:
            val, pos = _varint(buf, pos)
            yield fnum, wtype, val
        elif wtype == 2:
            ln, pos = _varint(buf, pos)
            yield fnum, wtype, (pos, pos + ln)
            pos += ln
        elif wtype == 1:
            yield fnum, wtype, buf[pos:pos + 8]
            pos += 8
        elif wtype == 5:
            yield fnum, wtype, buf[pos:pos + 4]
            pos += 4
        else:  # pragma: no cover - groups are not used by OSM PBF
            raise ValueError(f"unsupported wire type {wtype}")


def _packed_uint(buf: bytes, start: int, end: int) -> list[int]:
    out = []
    append = out.append
    pos = start
    while pos < end:
        result = 0
        shift = 0
        while True:
            b = buf[pos]
            pos += 1
            result |= (b & 0x7F) << shift
            if b < 0x80:
                break
            shift += 7
        append(result)
    return out


def _packed_sint_delta(buf: bytes, start: int, end: int) -> list[int]:
    """Packed zig-zag sint64 values that are delta coded (ids, lat, lon, refs)."""
    out = []
    append = out.append
    pos = start
    acc = 0
    while pos < end:
        result = 0
        shift = 0
        while True:
            b = buf[pos]
            pos += 1
            result |= (b & 0x7F) << shift
            if b < 0x80:
                break
            shift += 7
        acc += (result >> 1) ^ -(result & 1)
        append(acc)
    return out


def _zigzag(v: int) -> int:
    return (v >> 1) ^ -(v & 1)


# --------------------------------------------------------------------------- #
# public data types
# --------------------------------------------------------------------------- #

@dataclass(slots=True)
class Node:
    id: int
    lat: float
    lon: float
    tags: dict[str, str]


@dataclass(slots=True)
class Way:
    id: int
    tags: dict[str, str]
    refs: list[int]


@dataclass(slots=True)
class Member:
    type: str  # "node" | "way" | "relation"
    ref: int
    role: str


@dataclass(slots=True)
class Relation:
    id: int
    tags: dict[str, str]
    members: list[Member] = field(default_factory=list)


_MEMBER_TYPES = ("node", "way", "relation")


# --------------------------------------------------------------------------- #
# file / block iteration
# --------------------------------------------------------------------------- #

def _blobs(fp: BinaryIO) -> Iterator[tuple[str, bytes]]:
    while True:
        head = fp.read(4)
        if len(head) < 4:
            return
        (hlen,) = struct.unpack(">I", head)
        hbuf = fp.read(hlen)
        btype = ""
        datasize = 0
        for fnum, _, val in _fields(hbuf):
            if fnum == 1:
                s, e = val  # type: ignore[misc]
                btype = hbuf[s:e].decode()
            elif fnum == 3:
                datasize = val  # type: ignore[assignment]
        blob = fp.read(datasize)
        raw = None
        for fnum, _, val in _fields(blob):
            s, e = val if isinstance(val, tuple) else (0, 0)
            if fnum == 1:
                raw = blob[s:e]
            elif fnum == 3:
                raw = zlib.decompress(blob[s:e])
            elif fnum in (4, 5, 6, 7):
                raise ValueError("only raw/zlib PBF blobs are supported")
        if raw is not None:
            yield btype, raw


class Block:
    """One decoded PrimitiveBlock. Groups are decoded lazily per kind."""

    __slots__ = ("buf", "strings", "granularity", "lat_off", "lon_off", "groups")

    def __init__(self, buf: bytes):
        self.buf = buf
        self.strings: list[str] = []
        self.granularity = 100
        self.lat_off = 0
        self.lon_off = 0
        self.groups: list[tuple[int, int]] = []
        for fnum, _, val in _fields(buf):
            if fnum == 1:
                s, e = val  # type: ignore[misc]
                self.strings = [buf[a:b].decode("utf-8", "replace") for f, _, (a, b) in _fields(buf, s, e) if f == 1]  # type: ignore[misc]
            elif fnum == 2:
                self.groups.append(val)  # type: ignore[arg-type]
            elif fnum == 17:
                self.granularity = val  # type: ignore[assignment]
            elif fnum == 19:
                self.lat_off = val  # type: ignore[assignment]
            elif fnum == 20:
                self.lon_off = val  # type: ignore[assignment]

    def kinds(self) -> set[str]:
        """Which element kinds this block contains (cheap: no element decoding)."""
        out = set()
        buf = self.buf
        for gs, ge in self.groups:
            for fnum, _, _ in _fields(buf, gs, ge):
                out.add({1: "node", 2: "node", 3: "way", 4: "relation"}.get(fnum, "other"))
                break
        return out

    def _tags(self, keys: list[int], vals: list[int]) -> dict[str, str]:
        st = self.strings
        return {st[k]: st[v] for k, v in zip(keys, vals)}

    # -- nodes ----------------------------------------------------------- #
    def nodes(self, want: Callable[[int, int, int], bool] | None = None, tagged_only: bool = False) -> Iterator[Node]:
        """Yield nodes. ``want(id, lat_nano, lon_nano)`` filters before tags are built."""
        buf = self.buf
        gran = self.granularity
        lat_off, lon_off = self.lat_off, self.lon_off
        st = self.strings
        for gs, ge in self.groups:
            for fnum, _, val in _fields(buf, gs, ge):
                if fnum == 2:  # DenseNodes
                    ids = lats = lons = kv = None
                    ds, de = val  # type: ignore[misc]
                    for f2, _, v2 in _fields(buf, ds, de):
                        if f2 == 1:
                            ids = _packed_sint_delta(buf, *v2)  # type: ignore[misc]
                        elif f2 == 8:
                            lats = _packed_sint_delta(buf, *v2)  # type: ignore[misc]
                        elif f2 == 9:
                            lons = _packed_sint_delta(buf, *v2)  # type: ignore[misc]
                        elif f2 == 10:
                            kv = _packed_uint(buf, *v2)  # type: ignore[misc]
                    if ids is None:
                        continue
                    kvpos = 0
                    nkv = len(kv) if kv else 0
                    for i, nid in enumerate(ids):
                        tags: dict[str, str] | None = None
                        has_tags = False
                        if kv is not None and kvpos < nkv:
                            if kv[kvpos] != 0:
                                has_tags = True
                                start = kvpos
                                while kv[kvpos] != 0:
                                    kvpos += 2
                                tag_slice = (start, kvpos)
                            kvpos += 1
                        if tagged_only and not has_tags:
                            continue
                        la = lat_off + gran * lats[i]  # type: ignore[index]
                        lo = lon_off + gran * lons[i]  # type: ignore[index]
                        if want is not None and not want(nid, la, lo):
                            continue
                        if has_tags:
                            s0, s1 = tag_slice
                            tags = {st[kv[j]]: st[kv[j + 1]] for j in range(s0, s1, 2)}  # type: ignore[index]
                        yield Node(nid, la * 1e-9, lo * 1e-9, tags or {})
                elif fnum == 1:  # plain Node
                    ns, ne = val  # type: ignore[misc]
                    nid = 0
                    la = lo = 0
                    keys: list[int] = []
                    vals: list[int] = []
                    for f2, _, v2 in _fields(buf, ns, ne):
                        if f2 == 1:
                            nid = _zigzag(v2)  # type: ignore[arg-type]
                        elif f2 == 2:
                            keys = _packed_uint(buf, *v2)  # type: ignore[misc]
                        elif f2 == 3:
                            vals = _packed_uint(buf, *v2)  # type: ignore[misc]
                        elif f2 == 8:
                            la = lat_off + gran * _zigzag(v2)  # type: ignore[arg-type]
                        elif f2 == 9:
                            lo = lon_off + gran * _zigzag(v2)  # type: ignore[arg-type]
                    if tagged_only and not keys:
                        continue
                    if want is not None and not want(nid, la, lo):
                        continue
                    yield Node(nid, la * 1e-9, lo * 1e-9, self._tags(keys, vals))
                else:
                    break  # group holds ways/relations

    # -- ways ------------------------------------------------------------ #
    def ways(self, keep: Callable[[dict[str, str], int], bool] | None = None) -> Iterator[Way]:
        """Yield ways. ``keep(tags, id)`` is evaluated before node refs are decoded."""
        buf = self.buf
        for gs, ge in self.groups:
            for fnum, _, val in _fields(buf, gs, ge):
                if fnum != 3:
                    break
                ws, we = val  # type: ignore[misc]
                wid = 0
                keys: list[int] = []
                vals: list[int] = []
                refs_slice = None
                for f2, _, v2 in _fields(buf, ws, we):
                    if f2 == 1:
                        wid = v2  # type: ignore[assignment]
                    elif f2 == 2:
                        keys = _packed_uint(buf, *v2)  # type: ignore[misc]
                    elif f2 == 3:
                        vals = _packed_uint(buf, *v2)  # type: ignore[misc]
                    elif f2 == 8:
                        refs_slice = v2
                tags = self._tags(keys, vals)
                if keep is not None and not keep(tags, wid):
                    continue
                refs = _packed_sint_delta(buf, *refs_slice) if refs_slice else []  # type: ignore[misc]
                yield Way(wid, tags, refs)

    # -- relations ------------------------------------------------------- #
    def relations(self, keep: Callable[[dict[str, str]], bool] | None = None) -> Iterator[Relation]:
        buf = self.buf
        st = self.strings
        for gs, ge in self.groups:
            for fnum, _, val in _fields(buf, gs, ge):
                if fnum != 4:
                    break
                rs, re_ = val  # type: ignore[misc]
                rid = 0
                keys: list[int] = []
                vals: list[int] = []
                roles: list[int] = []
                memids: list[int] = []
                types: list[int] = []
                for f2, _, v2 in _fields(buf, rs, re_):
                    if f2 == 1:
                        rid = v2  # type: ignore[assignment]
                    elif f2 == 2:
                        keys = _packed_uint(buf, *v2)  # type: ignore[misc]
                    elif f2 == 3:
                        vals = _packed_uint(buf, *v2)  # type: ignore[misc]
                    elif f2 == 8:
                        roles = _packed_uint(buf, *v2)  # type: ignore[misc]
                    elif f2 == 9:
                        memids = _packed_sint_delta(buf, *v2)  # type: ignore[misc]
                    elif f2 == 10:
                        types = _packed_uint(buf, *v2)  # type: ignore[misc]
                tags = self._tags(keys, vals)
                if keep is not None and not keep(tags):
                    continue
                members = [Member(_MEMBER_TYPES[t], m, st[r]) for t, m, r in zip(types, memids, roles)]
                yield Relation(rid, tags, members)


def blocks(path: str, kinds: set[str] | None = None) -> Iterator[Block]:
    """Iterate PrimitiveBlocks, optionally only those holding the given element kinds."""
    with open(path, "rb") as fp:
        for btype, raw in _blobs(fp):
            if btype != "OSMData":
                continue
            block = Block(raw)
            if kinds is None or block.kinds() & kinds:
                yield block


def header_timestamp(path: str) -> str | None:
    """Return the replication timestamp from the OSMHeader block, if present (ISO-8601)."""
    import datetime as _dt

    with open(path, "rb") as fp:
        for btype, raw in _blobs(fp):
            if btype != "OSMHeader":
                return None
            for fnum, _, val in _fields(raw):
                if fnum == 32:  # osmosis_replication_timestamp (seconds)
                    return _dt.datetime.fromtimestamp(val, _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # type: ignore[arg-type]
            return None
    return None
