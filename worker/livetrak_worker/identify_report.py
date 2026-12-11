"""Comparison of the window fingerprints and voting rules on the golden sessions.

    python -m livetrak_worker.identify_report --truth truth.json --session-root DIR --out-dir eval-results/phase4a
    python -m livetrak_worker.identify_report --cost clap --truth truth.json --session-root DIR --session FOLDER

Reads the truth file and the audio, writes `identify-report.json` and
`identify-report.md` (the tables) to `--out-dir`. No database. Everything is
leave one session out, as in the harness: a session's regions are answered
from an index of the *other* sessions' confirmed takes only.

What is asked, per configuration (`CONFIGS`) and held-out session:

 - every golden region with a song: `known` if the song has a take in the
   training sessions, `unseen` if not (it can only be "unknown");
 - the rejected regions, and the segmenter's proposals that overlap no
   golden region (`invented`: mostly jams), except those lying inside a
   rejected region, which is asked about itself.

Tables
------
identification   top-1 and top-3 over the known regions, the share of their
                 windows whose own label is right, per fold and in total.
open set         the confidence of the known regions against that of the
                 unseen, invented and rejected ones: the area under the ROC
                 curve, and, at the threshold that keeps 95% of the known
                 regions, the share of the others that falls below it. The
                 threshold is also chosen on two folds and applied to the
                 third (`held out`).
boundaries       pairs of golden regions at most `PAIR_GAP_SECONDS` apart.
                 Different songs: the window labels over the two are cut
                 where two constant stretches fit them best; a hit is a cut
                 within 5 s (or 10 s) of the gap between the regions. Same
                 song twice: the labels cannot change, so the cut is put at
                 the largest fall of `identify.matched_positions`.
PC aux           the same accuracy apart for regions where the aux input
                 (the original recording, played along to) carries signal.
grouping         regions clustered without labels (`grouping.py`).
cost             `--cost`: one whole session embedded in a process of its own.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import resource
import sys
import time
from collections import Counter
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np

from . import evaluate as ev
from . import grouping
from . import identify as idf
from .fingerprints import FINGERPRINTS, ClapFingerprint
from .windows import SessionWindows, WindowParams, embed_session, embed_windows, is_aux_track, mix_blocks, mix_tracks

log = logging.getLogger(__name__)

PAIR_GAP_SECONDS = 20.0      # golden regions this close are "back to back"
AUX_DB = -50.0               # the aux input carries signal in a frame above this
AUX_SHARE = 0.25             # ... and in a region when this share of its frames does
KEEP_KNOWN = 0.95            # the open-set threshold keeps this share of the known regions
SHORT_SECONDS = 100.0        # a take under this is a false start or a part
RESTART_FALL = 0.3           # a fall of the matched position by this much is a restart

PITCHED = WindowParams()
ALL = WindowParams(mix="all")

# label -> method. The first of each fingerprint is the one its grouping is measured with.
CONFIGS: dict[str, idf.Method] = {
    "chroma knn5": idf.Method("chroma"),
    "chroma knn1": idf.Method("chroma", k=1),
    "chroma knn15": idf.Method("chroma", k=15),
    "chroma centroid": idf.Method("chroma", rule="centroid"),
    "chroma knn5 +drums": idf.Method("chroma", ALL),
    "chroma knn5 20s/10s": idf.Method("chroma", WindowParams(20.0, 10.0)),
    "chroma knn5 5s/2.5s": idf.Method("chroma", WindowParams(5.0, 2.5)),
    "chroma-ki knn5": idf.Method("chroma-ki"),
    "mfcc knn5": idf.Method("mfcc", center=True),
    "mfcc knn5 +drums": idf.Method("mfcc", ALL, center=True),
    "clap knn5": idf.Method("clap"),
    "clap knn1": idf.Method("clap", k=1),
    "clap knn15": idf.Method("clap", k=15),
    "clap centroid": idf.Method("clap", rule="centroid"),
    "clap knn1 centred": idf.Method("clap", k=1, center=True),
    "clap knn1 +drums": idf.Method("clap", ALL, k=1),
}
GROUPING = ("chroma knn5", "chroma knn5 +drums", "chroma-ki knn5", "mfcc knn5", "clap knn5", "clap knn1 +drums")


# --- what is asked ----------------------------------------------------------------------------

def proposals(truth: ev.Truth, root: Path, cache: ev.FeatureCache) -> dict[str, list[dict[str, Any]]]:
    """Per session folder, what the segmentation proposes (the harness's run)."""
    results = ev.run(truth.golden, session_root=root, cache=cache)
    return {s.folder: s.predicted for s in results.sessions}


def invented(predicted: Sequence[dict[str, Any]], rejected: Sequence[ev.TruthRegion] = ()) -> list[ev.Bounds]:
    """The proposals that overlap no golden region, without those that lie
    mostly inside a rejected region: that audio is asked about once, as the
    rejected region."""
    spans = [(p["start"], p["end"]) for p in predicted if p["kind"] in ("invented", "invented_rejected")]
    return [b for b in spans if not any(ev.inside(b, r.bounds) >= 0.5 for r in rejected)]


def aux_share(session: ev.TruthSession, root: Path, cache: ev.FeatureCache, bounds: ev.Bounds) -> float:
    """The share of the region's loudness frames in which an aux track carries signal."""
    best = 0.0
    for track in session.tracks:
        path = root / session.folder / track.file
        if not is_aux_track(track.name) or not path.is_file():
            continue
        rms = cache.rms(session.folder, path)
        a, b = int(bounds[0] / ev.FRAME_SECONDS), int(bounds[1] / ev.FRAME_SECONDS)
        frames = rms[a:b]
        if len(frames):
            best = max(best, float((20 * np.log10(np.maximum(frames, 1e-9)) > AUX_DB).mean()))
    return best


def fitted(method: idf.Method, truth: ev.Truth, session: ev.TruthSession, root: Path,
           cache_dir: Path | None) -> idf.WindowIdentifier:
    identifier = idf.WindowIdentifier(method, cache_dir)
    identifier.fit([s for s in truth.sessions if s.id != session.id and s.folder != session.folder], root)
    return identifier


# --- boundaries --------------------------------------------------------------------------------

def label_cut(labels: np.ndarray) -> tuple[int, int, int] | None:
    """Where two constant stretches fit `labels` best: (index of the first
    window of the second stretch, the first stretch's label, the second's);
    None when no cut gives two different labels."""
    best: tuple[int, int, int, int] | None = None
    for t in range(1, len(labels)):
        (x, nx), = Counter(labels[:t].tolist()).most_common(1)
        (y, ny), = Counter(labels[t:].tolist()).most_common(1)
        if x != y and (best is None or nx + ny > best[0]):
            best = (nx + ny, t, x, y)
    return best[1:] if best else None


def restart_cut(positions: np.ndarray, span: int = 3) -> tuple[int, float] | None:
    """Where the matched position falls the most (mean of the `span` windows
    before against the `span` after): (index of the first window after, the fall)."""
    best: tuple[int, float] | None = None
    for t in range(1, len(positions)):
        fall = float(positions[max(0, t - span):t].mean() - positions[t:t + span].mean())
        if best is None or fall > best[1]:
            best = (t, fall)
    return best


def gap_error(cut_time: float, a: ev.TruthRegion, b: ev.TruthRegion) -> float:
    """How far a cut is from the gap between two regions (0 inside it)."""
    return max(a.end - cut_time, cut_time - b.start, 0.0)


def boundary_pairs(session: ev.TruthSession, predicted: Sequence[dict[str, Any]], known: set[int],
                   windows: SessionWindows, labels: np.ndarray, positions: np.ndarray) -> list[dict[str, Any]]:
    songs = sorted((r for r in session.songs if r.song_id is not None), key=lambda r: r.start)
    centres = windows.starts + windows.params.window_seconds / 2
    out = []
    for a, b in zip(songs, songs[1:]):
        if b.start - a.end > PAIR_GAP_SECONDS or a.song_id not in known or b.song_id not in known:
            continue
        glued = any(ev.inside(a.bounds, (p["start"], p["end"])) >= 0.5 and ev.inside(b.bounds, (p["start"], p["end"])) >= 0.5
                    for p in predicted)
        at = np.flatnonzero(windows.valid & (centres >= a.start) & (centres <= b.end))
        pair: dict[str, Any] = {"same_song": a.song_id == b.song_id, "glued": glued, "gap": b.start - a.end,
                                "label_error": None, "label_songs_right": None, "restart_error": None}
        if len(at) >= 2:
            cut = label_cut(labels[at])
            if cut is not None:
                t, x, y = cut
                pair["label_error"] = gap_error((centres[at[t - 1]] + centres[at[t]]) / 2, a, b)
                pair["label_songs_right"] = bool(x == a.song_id and y == b.song_id)
            fall = restart_cut(positions[at])
            if fall is not None and fall[1] >= RESTART_FALL:
                pair["restart_error"] = gap_error((centres[at[fall[0] - 1]] + centres[at[fall[0]]]) / 2, a, b)
        out.append(pair)
    return out


# --- one configuration ----------------------------------------------------------------------------

def ask(method: idf.Method, truth: ev.Truth, root: Path, cache_dir: Path | None, cache: ev.FeatureCache,
        proposed: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    """Every region's answer (`regions`) and every back-to-back pair (`pairs`)."""
    regions: list[dict[str, Any]] = []
    pairs: list[dict[str, Any]] = []
    for session in truth.golden:
        identifier = fitted(method, truth, session, root, cache_dir)
        known = {int(s) for s in identifier.index.song_ids}
        blind = ev.BlindSession(session.id, session.folder, root / session.folder, session.tracks, session.markers)
        asked: list[tuple[str, ev.Bounds, int | None]] = []
        for r in session.songs:
            if r.song_id is not None:
                asked.append(("known" if r.song_id in known else "unseen", r.bounds, r.song_id))
        asked += [("rejected", r.bounds, None) for r in session.rejected]
        asked += [("invented", b, None) for b in invented(proposed[session.folder], session.rejected)]
        for (kind, bounds, song), guess in zip(asked, identifier.explain(blind, [b for _, b, _ in asked])):
            regions.append({
                "fold": session.folder, "kind": kind, "start": bounds[0], "end": bounds[1], "song": song,
                "guess": guess.song_id, "top3": guess.ranking[:3], "confidence": guess.confidence,
                "share": guess.scores[0] if guess.scores else 0.0,
                "windows": int(len(guess.labels)),
                "windows_right": int((guess.labels == song).sum()) if song is not None else 0,
                "aux": aux_share(session, root, cache, bounds),
            })
        windows = identifier.windows(blind.path, blind.tracks)
        labels, _ = idf.label_windows(identifier.index, windows, method)
        positions = idf.matched_positions(identifier.index, windows)
        for pair in boundary_pairs(session, proposed[session.folder], known, windows, labels, positions):
            pairs.append({"fold": session.folder, **pair})
    return {"regions": regions, "pairs": pairs}


def accuracy(regions: Sequence[dict[str, Any]]) -> dict[str, Any]:
    known = [r for r in regions if r["kind"] == "known"]
    n_windows = sum(r["windows"] for r in known)
    return {
        "known": len(known), "unseen": sum(1 for r in regions if r["kind"] == "unseen"),
        "top1": ev.ratio(sum(1 for r in known if r["guess"] == r["song"]), len(known)),
        "top3": ev.ratio(sum(1 for r in known if r["song"] in r["top3"]), len(known)),
        "windows": n_windows, "window_accuracy": ev.ratio(sum(r["windows_right"] for r in known), n_windows),
    }


def auc(positive: Sequence[float], negative: Sequence[float]) -> float | None:
    """The chance that a positive scores above a negative (ties count half)."""
    if not len(positive) or not len(negative):
        return None
    p, n = np.asarray(positive)[:, None], np.asarray(negative)[None, :]
    return float((p > n).mean() + 0.5 * (p == n).mean())


def keep_threshold(known: Sequence[float], keep: float = KEEP_KNOWN) -> float:
    """The highest threshold at or above which at least `keep` of `known` lies."""
    ordered = np.sort(np.asarray(known))
    return float(ordered[int(np.floor((1 - keep) * len(ordered) + 1e-9))])


def quantiles(values: Sequence[float]) -> list[float] | None:
    return [round(float(q), 4) for q in np.percentile(values, [0, 5, 25, 50, 75, 95, 100])] if len(values) else None


def open_set(regions: Sequence[dict[str, Any]], score: str = "confidence") -> dict[str, Any]:
    known = [r for r in regions if r["kind"] == "known"]
    right = [r[score] for r in known if r["guess"] == r["song"]]
    others = {kind: [r for r in regions if r["kind"] == kind] for kind in ("unseen", "invented", "rejected")}
    out: dict[str, Any] = {"score": score, "known": len(known), "known_right": len(right),
                           "quantiles": {"known_right": quantiles(right)}}
    if not known:
        return out
    threshold = keep_threshold([r[score] for r in known])
    out["threshold"] = threshold
    out["known_kept"] = ev.ratio(sum(1 for r in known if r[score] >= threshold), len(known))
    folds = sorted({r["fold"] for r in regions})
    held = {f: keep_threshold([r[score] for r in known if r["fold"] != f]) if any(r["fold"] != f for r in known) else None
            for f in folds}
    out["held_out_thresholds"] = held
    kept = [r for r in known if held[r["fold"]] is not None]
    out["held_out_known_kept"] = ev.ratio(sum(1 for r in kept if r[score] >= held[r["fold"]]), len(kept))
    everything: list[dict[str, Any]] = []
    for kind, rows in others.items():
        everything += rows
        usable = [r for r in rows if held[r["fold"]] is not None]
        out[kind] = {
            "n": len(rows), "auc": auc(right, [r[score] for r in rows]),
            "flagged": ev.ratio(sum(1 for r in rows if r[score] < threshold), len(rows)),
            "held_out_flagged": ev.ratio(sum(1 for r in usable if r[score] < held[r["fold"]]), len(usable)),
        }
        out["quantiles"][kind] = quantiles([r[score] for r in rows])
    out["all"] = {"n": len(everything), "auc": auc(right, [r[score] for r in everything]),
                  "flagged": ev.ratio(sum(1 for r in everything if r[score] < threshold), len(everything))}
    return out


def boundaries(pairs: Sequence[dict[str, Any]]) -> dict[str, Any]:
    def within(rows: Sequence[dict[str, Any]], key: str, seconds: float) -> int:
        return sum(1 for p in rows if p[key] is not None and p[key] <= seconds + 1e-9)

    different = [p for p in pairs if not p["same_song"]]
    same = [p for p in pairs if p["same_song"]]
    return {
        "different_songs": {
            "pairs": len(different), "glued": sum(1 for p in different if p["glued"]),
            "cut_within_5": within(different, "label_error", 5.0), "cut_within_10": within(different, "label_error", 10.0),
            "songs_right": sum(1 for p in different if p["label_songs_right"]),
        },
        "same_song": {
            "pairs": len(same), "glued": sum(1 for p in same if p["glued"]),
            "label_cut_within_10": within(same, "label_error", 10.0),
            "restart_within_5": within(same, "restart_error", 5.0), "restart_within_10": within(same, "restart_error", 10.0),
            "glued_restart_within_10": within([p for p in same if p["glued"]], "restart_error", 10.0),
        },
    }


def aux_split(regions: Sequence[dict[str, Any]]) -> dict[str, Any]:
    out = {}
    for name, rows in (("with_aux", [r for r in regions if r["aux"] >= AUX_SHARE]),
                       ("without_aux", [r for r in regions if r["aux"] < AUX_SHARE])):
        known = [r for r in rows if r["kind"] == "known"]
        out[name] = {**accuracy(rows), "golden": sum(1 for r in rows if r["kind"] in ("known", "unseen")),
                     "median_confidence": float(np.median([r["confidence"] for r in known])) if known else None}
    return out


def summarise(method: idf.Method, asked: dict[str, Any]) -> dict[str, Any]:
    regions = asked["regions"]
    folds = sorted({r["fold"] for r in regions})
    return {
        "method": {"fingerprint": method.fingerprint, "rule": method.rule, "k": method.k, "center": method.center,
                   "window_seconds": method.windows.window_seconds, "hop_seconds": method.windows.hop_seconds,
                   "mix": method.windows.mix},
        "folds": {f: accuracy([r for r in regions if r["fold"] == f]) for f in folds},
        "total": accuracy(regions),
        "open_set": open_set(regions),
        "open_set_by_share": open_set(regions, "share"),
        "boundaries": boundaries(asked["pairs"]),
        "aux": aux_split(regions),
    }


# --- grouping ----------------------------------------------------------------------------------------

def grouping_items(method: idf.Method, truth: ev.Truth, root: Path, cache_dir: Path | None,
                   proposed: dict[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """Every golden region with a song, every rejected region and every
    invented proposal, with its windows."""
    fingerprint = FINGERPRINTS[method.fingerprint]()
    items = []
    for session in truth.golden:
        w = embed_session(root / session.folder, session.tracks, fingerprint, method.windows, cache_dir)
        spans = [("song", r.bounds, r.song_id) for r in session.songs if r.song_id is not None]
        spans += [("rejected", r.bounds, None) for r in session.rejected]
        spans += [("invented", b, None) for b in invented(proposed[session.folder], session.rejected)]
        for kind, bounds, song in spans:
            at = w.inside(*bounds)
            if len(at):
                items.append({"kind": kind, "song": song, "session": session.folder, "seconds": bounds[1] - bounds[0],
                              "vectors": w.vectors[at]})
    return items


def similarity_matrix(items: Sequence[dict[str, Any]], how: str, centre: bool) -> np.ndarray:
    vectors = [i["vectors"] for i in items]
    if centre:
        vectors = grouping.centered(vectors)
    return grouping.set_similarity(vectors) if how == "set" else grouping.mean_similarity(vectors)


def all_hidden(items: Sequence[dict[str, Any]], sim: np.ndarray, threshold: float) -> dict[str, Any]:
    """Every label hidden at once: the grouping against the true songs."""
    groups = grouping.cluster(sim, threshold)
    songs = [i["song"] for i in items]
    scores = grouping.pair_scores(groups, songs)
    n = len(items)
    cross = same = cross_hit = same_hit = 0
    for i in range(n):
        for j in range(i + 1, n):
            if songs[i] is None or songs[i] != songs[j]:
                continue
            if items[i]["session"] == items[j]["session"]:
                same += 1
                same_hit += groups[i] == groups[j]
            else:
                cross += 1
                cross_hit += groups[i] == groups[j]
    # per song: is each take in the song's largest group? short takes apart
    in_main = {"short": [0, 0], "long": [0, 0]}
    for song in sorted({s for s in songs if s is not None}):
        members = [i for i, s in enumerate(songs) if s == song]
        if len(members) < 2:
            continue
        values, counts = np.unique(groups[members], return_counts=True)
        main = values[np.argmax(counts)]
        for i in members:
            key = "short" if items[i]["seconds"] < SHORT_SECONDS else "long"
            in_main[key][0] += int(groups[i] == main)
            in_main[key][1] += 1
    return {**scores, "ari": grouping.adjusted_rand(groups, songs), "groups": int(groups.max() + 1),
            "cross_session_recall": ev.ratio(int(cross_hit), cross), "cross_session_pairs": cross,
            "same_session_recall": ev.ratio(int(same_hit), same), "same_session_pairs": same,
            "short_in_main_group": ev.ratio(*in_main["short"]), "short_takes": in_main["short"][1],
            "long_in_main_group": ev.ratio(*in_main["long"]), "long_takes": in_main["long"][1]}


def hidden_songs(items: Sequence[dict[str, Any]], sim: np.ndarray, threshold: float) -> dict[str, Any]:
    """One song's label hidden at a time: its takes pooled with everything
    that is truly unknown (invented proposals, rejected regions, takes of
    songs that occur in one session only) and clustered."""
    sessions_of: dict[int, set[str]] = {}
    for i in items:
        if i["song"] is not None:
            sessions_of.setdefault(i["song"], set()).add(i["session"])
    repeated = sorted(s for s, where in sessions_of.items() if len(where) >= 2)
    unknown = [n for n, i in enumerate(items) if i["song"] is None or i["song"] not in repeated]
    jams = [n for n, i in enumerate(items) if i["song"] is None]
    takes = in_group = group_size = 0
    jam_groups: list[int] = []     # sizes of the groups made of jams only (two or more)
    jams_with_songs = 0
    per_song = {}
    for song in repeated:
        members = [n for n, i in enumerate(items) if i["song"] == song]
        pool = members + unknown
        groups = grouping.cluster(sim[np.ix_(pool, pool)], threshold)
        found = grouping.song_group(groups, range(len(members)))
        per_song[str(song)] = found
        takes += found["takes"]
        in_group += found["in_group"]
        group_size += found["group_size"]
        is_jam = np.array([n in jams for n in pool])
        for g in np.unique(groups):
            inside = groups == g
            if is_jam[inside].all():
                if inside.sum() >= 2:
                    jam_groups.append(int(inside.sum()))
            else:
                jams_with_songs += int(is_jam[inside].sum())
    runs = max(len(repeated), 1)
    return {"songs": len(repeated), "takes": takes, "recall": ev.ratio(in_group, takes),
            "purity": ev.ratio(in_group, group_size), "jams": len(jams),
            "jam_only_groups_per_run": len(jam_groups) / runs, "largest_jam_only_group": max(jam_groups, default=1),
            "jams_grouped_with_songs_per_run": jams_with_songs / runs, "per_song": per_song}


def pair_similarities(items: Sequence[dict[str, Any]], sim: np.ndarray) -> dict[str, Any]:
    """Median similarity of pairs of takes: the same song or not, in the same
    session or not. The same-session ones share that day's room sound."""
    buckets: dict[str, list[float]] = {"same_song_same_session": [], "same_song_cross_session": [],
                                       "other_song_same_session": [], "other_song_cross_session": []}
    for i in range(len(items)):
        for j in range(i + 1, len(items)):
            a, b = items[i], items[j]
            if a["song"] is None or b["song"] is None:
                continue
            key = ("same_song" if a["song"] == b["song"] else "other_song") + \
                  ("_same_session" if a["session"] == b["session"] else "_cross_session")
            buckets[key].append(float(sim[i, j]))
    return {k: {"pairs": len(v), "median": float(np.median(v)) if v else None} for k, v in buckets.items()}


def grouping_report(method: idf.Method, truth: ev.Truth, root: Path, cache_dir: Path | None,
                    proposed: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    items = grouping_items(method, truth, root, cache_dir, proposed)
    out: dict[str, Any] = {"regions": len(items), "songs": sum(1 for i in items if i["kind"] == "song"),
                           "jams": sum(1 for i in items if i["song"] is None), "variants": {}}
    for how in ("set", "mean"):
        for centre in (False, True):
            sim = similarity_matrix(items, how, centre)
            off = sim[np.triu_indices(len(sim), 1)]
            grid = np.linspace(np.percentile(off, 20), off.max(), 81)
            scan = [(float(t), all_hidden(items, sim, float(t))) for t in grid]
            best = max(range(len(scan)), key=lambda i: scan[i][1]["f"] or 0.0)
            step = 6   # grid points between the thresholds shown
            shown = [i for i in (best - 2 * step, best - step, best, best + step) if 0 <= i < len(scan)]
            out["variants"][f"{how}{' centred' if centre else ''}"] = {
                "ship": scan[best][0],
                "pair_similarity": pair_similarities(items, sim),
                "thresholds": [{"threshold": scan[i][0], "all_hidden": scan[i][1],
                                "hidden_song": hidden_songs(items, sim, scan[i][0])} for i in shown],
            }
    return out


# --- the truth, in numbers ------------------------------------------------------------------------------

def thinness(truth: ev.Truth) -> dict[str, Any]:
    takes: dict[int, Counter[str]] = {}
    for s in truth.golden:
        for r in idf.training_takes(s):
            takes.setdefault(r.song_id, Counter())[s.folder] += 1  # type: ignore[arg-type]
    per_song = sorted((sum(c.values()) for c in takes.values()), reverse=True)
    return {
        "sessions": len(truth.golden), "takes": sum(per_song), "songs": len(takes),
        "songs_in_2_or_more_sessions": sum(1 for c in takes.values() if len(c) >= 2),
        "songs_in_every_session": sum(1 for c in takes.values() if len(c) == len(truth.golden)),
        "songs_in_one_session": sum(1 for c in takes.values() if len(c) == 1),
        "songs_with_one_take": sum(1 for n in per_song if n == 1),
        "takes_per_song": per_song,
        "rejected": sum(len(s.rejected) for s in truth.golden),
    }


# --- cost -------------------------------------------------------------------------------------------------

def cost(name: str, session: ev.TruthSession, root: Path, params: WindowParams, threads: int) -> dict[str, Any]:
    """One session embedded from the audio, no cache: wall and CPU seconds
    (ffmpeg's included) per hour of session, and this process's peak memory.
    Run it in a process of its own."""
    fingerprint = ClapFingerprint(threads=threads) if name == "clap" else FINGERPRINTS[name]()
    folder = root / session.folder
    paths = [folder / t.file for t in mix_tracks(session.tracks, params.mix) if (folder / t.file).is_file()]
    before = os.times()
    started = time.monotonic()
    w = embed_windows(mix_blocks(paths, fingerprint.sample_rate, round(params.hop_seconds * fingerprint.sample_rate)),
                      fingerprint, params)
    wall = time.monotonic() - started
    after = os.times()
    cpu = (after.user + after.system + after.children_user + after.children_system
           - before.user - before.system - before.children_user - before.children_system)
    hours = len(w.valid) * params.hop_seconds / 3600
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    peak_mb = peak / 1e6 if sys.platform == "darwin" else peak / 1e3   # bytes on macOS, kilobytes on Linux
    return {
        "fingerprint": name, "mix": params.mix, "window_seconds": params.window_seconds, "hop_seconds": params.hop_seconds,
        "threads": threads, "tracks": len(paths), "session_hours": hours,
        "windows": int(len(w.valid)), "embedded": int(w.valid.sum()), "dimensions": int(w.vectors.shape[1]),
        "wall_seconds_per_hour": wall / hours, "cpu_seconds_per_hour": cpu / hours, "peak_rss_mb": peak_mb,
        "float32_mb_per_hour": int(w.valid.sum()) * w.vectors.shape[1] * 4 / 1e6 / hours,
    }


# --- tables --------------------------------------------------------------------------------------------------

def pct(x: float | None) -> str:
    return "n/a" if x is None else f"{100 * x:.0f}%"


def num(x: float | None, digits: int = 2) -> str:
    return "n/a" if x is None else f"{x:.{digits}f}"


def markdown(rows: Sequence[Sequence[str]]) -> str:
    head, *body = rows
    return "\n".join(["| " + " | ".join(head) + " |", "|" + "---|" * len(head),
                      *("| " + " | ".join(r) + " |" for r in body)])


def tables(report: dict[str, Any]) -> str:
    out = []
    t = report["truth"]
    out.append(f"{t['sessions']} golden sessions, {t['takes']} confirmed takes of {t['songs']} songs"
               f" (takes per song: {', '.join(map(str, t['takes_per_song']))});"
               f" {t['songs_in_2_or_more_sessions']} songs have takes in two or more sessions,"
               f" {t['songs_in_every_session']} in all, {t['songs_in_one_session']} in one only;"
               f" {t['rejected']} rejected regions, {report['invented']} invented proposals.")
    configs = report["configs"]
    folds = sorted(next(iter(configs.values()))["folds"])

    rows = [["configuration", *(f"{f[:6]} top-1" for f in folds), "known", "top-1", "top-3", "windows right", "unseen"]]
    for name, c in configs.items():
        rows.append([name, *(f"{pct(c['folds'][f]['top1'])} of {c['folds'][f]['known']}" for f in folds),
                     str(c["total"]["known"]), pct(c["total"]["top1"]), pct(c["total"]["top3"]),
                     pct(c["total"]["window_accuracy"]), str(c["total"]["unseen"])])
    out += ["", "**Identification** (leave one session out; golden bounds; songs with a take in the training sessions)", "",
            markdown(rows)]

    rows = [["configuration", "AUC all", "threshold", "known kept", "unseen flagged", "invented flagged", "rejected flagged",
             "held out: kept", "unseen", "invented", "AUC by vote share"]]
    for name, c in configs.items():
        o, s = c["open_set"], c["open_set_by_share"]
        rows.append([name, num(o["all"]["auc"]), num(o["threshold"], 3), pct(o["known_kept"]),
                     f"{pct(o['unseen']['flagged'])} of {o['unseen']['n']}", f"{pct(o['invented']['flagged'])} of {o['invented']['n']}",
                     f"{pct(o['rejected']['flagged'])} of {o['rejected']['n']}", pct(o["held_out_known_kept"]),
                     pct(o["unseen"]["held_out_flagged"]), pct(o["invented"]["held_out_flagged"]), num(s["all"]["auc"])])
    out += ["", f"**Open set** (confidence; threshold keeping {pct(KEEP_KNOWN)} of the known regions; held out: threshold"
                " from the other two folds)", "", markdown(rows)]

    rows = [["configuration", "known right", "unseen", "invented", "rejected"]]
    for name, c in configs.items():
        q = c["open_set"]["quantiles"]
        rows.append([name, *("n/a" if q.get(k) is None else f"{q[k][1]:.3f} / {q[k][3]:.3f} / {q[k][5]:.3f}"
                             for k in ("known_right", "unseen", "invented", "rejected"))])
    out += ["", "**Confidence** (5th percentile / median / 95th)", "", markdown(rows)]

    rows = [["configuration", "different songs", "cut within 5 s", "within 10 s", "both songs right",
             "same song", "of them glued", "restart within 5 s", "within 10 s", "glued: within 10 s"]]
    for name, c in configs.items():
        d, s = c["boundaries"]["different_songs"], c["boundaries"]["same_song"]
        rows.append([name, str(d["pairs"]), str(d["cut_within_5"]), str(d["cut_within_10"]), str(d["songs_right"]),
                     str(s["pairs"]), str(s["glued"]), str(s["restart_within_5"]), str(s["restart_within_10"]),
                     str(s["glued_restart_within_10"])])
    out += ["", f"**Boundaries** (golden regions at most {PAIR_GAP_SECONDS:g} s apart, both songs known)", "", markdown(rows)]

    rows = [["configuration", "with aux: known", "top-1", "windows right", "median confidence",
             "without: known", "top-1", "windows right", "median confidence"]]
    for name, c in configs.items():
        a, b = c["aux"]["with_aux"], c["aux"]["without_aux"]
        rows.append([name, str(a["known"]), pct(a["top1"]), pct(a["window_accuracy"]), num(a["median_confidence"], 3),
                     str(b["known"]), pct(b["top1"]), pct(b["window_accuracy"]), num(b["median_confidence"], 3)])
    out += ["", "**PC aux** (regions where the aux input carries signal, against the rest)", "", markdown(rows)]

    for name, g in report.get("grouping", {}).items():
        rows = [["similarity", "threshold", "pair precision", "recall", "F", "ARI", "groups", "cross-session recall",
                 "same-session recall", "short takes in main group", "long", "hidden song: recall", "purity",
                 "jam-only groups", "largest", "jams grouped with songs"]]
        for variant, v in g["variants"].items():
            for row in v["thresholds"]:
                a, h = row["all_hidden"], row["hidden_song"]
                mark = " (ship)" if row["threshold"] == v["ship"] else ""
                rows.append([variant, f"{row['threshold']:.3f}{mark}", pct(a["precision"]), pct(a["recall"]), num(a["f"]),
                             num(a["ari"]), str(a["groups"]), pct(a["cross_session_recall"]), pct(a["same_session_recall"]),
                             f"{pct(a['short_in_main_group'])} of {a['short_takes']}", pct(a["long_in_main_group"]),
                             pct(h["recall"]), pct(h["purity"]), num(h["jam_only_groups_per_run"], 1),
                             str(h["largest_jam_only_group"]), f"{num(h['jams_grouped_with_songs_per_run'], 1)} of {h['jams']}"])
        out += ["", f"**Grouping, {name}** ({g['songs']} takes and {g['jams']} regions that are no song; all labels hidden,"
                    f" then one song at a time)", "", markdown(rows)]
        rows = [["similarity", "same song, same session", "same song, other session", "other song, same session",
                 "other song, other session"]]
        for variant, v in g["variants"].items():
            p = v["pair_similarity"]
            rows.append([variant, *(f"{num(p[k]['median'], 3)} ({p[k]['pairs']})" for k in
                                    ("same_song_same_session", "same_song_cross_session", "other_song_same_session",
                                     "other_song_cross_session"))])
        out += ["", f"Median similarity of pairs of takes, {name} (number of pairs)", "", markdown(rows)]
    return "\n".join(out) + "\n"


# --- command line ------------------------------------------------------------------------------------------

def build(truth: ev.Truth, root: Path, cache_dir: Path | None, only: Sequence[str] | None = None,
          with_grouping: bool = True) -> dict[str, Any]:
    cache = ev.FeatureCache(cache_dir)
    proposed = proposals(truth, root, cache)
    names = [n for n in CONFIGS if not only or n in only]
    report: dict[str, Any] = {
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "git": ev.git_state(),
        "truth": thinness(truth), "invented": sum(len(invented(proposed[s.folder], s.rejected)) for s in truth.golden),
        "configs": {}, "regions": {}, "grouping": {},
    }
    for name in names:
        started = time.monotonic()
        asked = ask(CONFIGS[name], truth, root, cache_dir, cache, proposed)
        report["configs"][name] = summarise(CONFIGS[name], asked)
        report["regions"][name] = asked
        log.info("%s: %.1f s", name, time.monotonic() - started)
    if with_grouping:
        for name in names:
            if name in GROUPING:
                report["grouping"][name] = grouping_report(CONFIGS[name], truth, root, cache_dir, proposed)
    return report


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m livetrak_worker.identify_report",
                                 description="Compare window fingerprints and voting rules on the golden sessions."
                                             " Reads the truth file and the audio; no database.")
    ap.add_argument("--truth", type=Path, required=True, metavar="FILE")
    ap.add_argument("--session-root", type=Path, required=True)
    ap.add_argument("--cache-dir", type=Path, default=None, help=f"window cache; default: {ev.default_cache_dir()}")
    ap.add_argument("--out-dir", type=Path, default=Path("eval-results"))
    ap.add_argument("--only", nargs="+", metavar="CONFIG", help=f"some of: {', '.join(CONFIGS)}")
    ap.add_argument("--no-grouping", action="store_true")
    ap.add_argument("--cost", metavar="FINGERPRINT", help="embed one session without the cache and print what it cost")
    ap.add_argument("--session", metavar="FOLDER", help="with --cost: the session (default: the first golden one)")
    ap.add_argument("--mix", default="pitched", help="with --cost")
    ap.add_argument("--threads", type=int, default=2, help="with --cost: onnxruntime threads (the pod has 2 CPUs)")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO if args.verbose else logging.WARNING, format="%(asctime)s %(message)s")
    truth = ev.read_truth(args.truth)
    root = args.session_root.expanduser()

    if args.cost:
        session = next((s for s in truth.golden if not args.session or s.folder == args.session), None)
        if session is None:
            raise SystemExit(f"not a golden session in the truth: {args.session}")
        result = cost(args.cost, session, root, WindowParams(mix=args.mix), args.threads)
        print(json.dumps(result, indent=1))
        return 0

    unknown = sorted(set(args.only or []) - set(CONFIGS))
    if unknown:
        raise SystemExit(f"--only: not a configuration: {', '.join(unknown)}")
    report = build(truth, root, args.cache_dir or ev.default_cache_dir(), args.only, not args.no_grouping)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    text = tables(report)
    (args.out_dir / "identify-report.json").write_text(json.dumps(report, indent=1, default=float) + "\n", encoding="utf-8")
    (args.out_dir / "identify-report.md").write_text(text, encoding="utf-8")
    print(text)
    print(f"written to {args.out_dir}/identify-report.json and .md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
