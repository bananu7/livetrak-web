"""Parameter search for the segmentation, scored by the evaluation harness.

    python -m livetrak_worker.tune --truth truth.json --session-root DIR \\
        --grid merge_gap_seconds=4:10:1 --grid min_span_seconds=45,50,55 \\
        [--random 500 --seed 1] [--out search.json]

Every candidate is a set of `segment.Params` overrides, run through
`evaluate.run` over the feature cache (a few milliseconds per session), so
the search scores exactly what `--param` on the harness would. It reads the
truth file and the cache only: no database, and nothing is applied anywhere.

Candidates
----------
`--grid KEY=V1,V2,...` or `KEY=LO:HI:STEP` (inclusive) names the values of one
parameter; with several, every combination is tried. `--random N` tries N
combinations drawn from that grid instead (without repeats, `--seed`), for
when the full grid is too large. The parameters as they are (`--param`
overrides included) are always candidate 0, the baseline.

Objective
---------
Over a set of sessions, with the counts added up as the harness does:

 - a candidate that **misses** a golden region in any of the sessions is out,
   whatever else it gains: a missed song is not found at all, an extra
   proposal is one click to delete;
 - the rest are ranked by region F (IoU >= 0.5), then boundary F within 10 s,
   then by how few parameters they change, then the baseline first: a tie
   keeps the defaults.

The report also counts the golden regions found with IoU >= 0.8. It is not
part of the objective, but it is the check on it: region F takes half a song
as a match, so a candidate can gain F by moving the cut inside a song it
still splits. One that finds no more songs well has found no more songs.

Leave one session out
---------------------
The best candidate over all sessions is the most overfitted one there is, so
the report also picks, for each session, the best candidate over the *other*
sessions and scores it on the one left out. Those held-out sessions, added
up, are what a new default can be expected to do on a session it has not
seen; if that is no better than the baseline, keep the defaults.

A session's score depends on its own audio only (the thresholds are
percentiles of the session), so each candidate is run once and the folds are
bookkeeping over the per-session counts.
"""

from __future__ import annotations

import argparse
import dataclasses
import itertools
import json
import random
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from . import evaluate as ev
from . import segment as seg

SEARCH_VERSION = 1
# a golden region is "found well" by a proposal with at least this IoU (the harness matches from 0.5)
WELL_IOU = 0.8
# the envelopes are computed at this frame length; segmenting at another is refused by the job
FIXED = ("frame_seconds",)

Changes = dict[str, Any]


@dataclass(frozen=True)
class Trial:
    changes: Changes                     # the overrides on top of the base parameters
    counts: dict[str, dict[str, Any]]    # session folder -> the harness's counts for it
    well: dict[str, int]                 # session folder -> golden regions found with IoU >= WELL_IOU

    def metrics(self, folders: Sequence[str] | None = None) -> dict[str, Any]:
        """The harness's metrics over `folders` (default: every session), counts added up."""
        total: dict[str, Any] | None = None
        for folder in (self.counts if folders is None else folders):
            total = ev.add_counts(total, self.counts[folder])
        if total is None:
            raise ValueError("no sessions to score")
        return ev.derive(total)

    def key(self, folders: Sequence[str] | None = None) -> tuple[float, float, int] | None:
        """What the search maximises over `folders`; None if a golden region
        is missed in any of them (see "Objective" above)."""
        folders = list(self.counts if folders is None else folders)
        if any(self.counts[f]["regions"]["golden_kinds"]["missed"] for f in folders):
            return None
        m = self.metrics(folders)
        return (round(m["regions"]["f"] or 0.0, 9), round(m["boundaries"]["10"]["both"]["f"] or 0.0, 9),
                -len(self.changes))


def parse_axis(text: str) -> tuple[str, list[Any]]:
    """`key=v1,v2` or `key=lo:hi:step` -> the parameter and its values, typed like the field."""
    defaults = seg.Params()
    key, sep, spec = text.partition("=")
    if not sep or not hasattr(defaults, key) or key in FIXED:
        names = ", ".join(f.name for f in dataclasses.fields(seg.Params) if f.name not in FIXED)
        raise SystemExit(f"--grid {text!r}: expected key=values with key one of: {names}")
    try:
        if ":" in spec:
            lo, hi, step = (float(x) for x in spec.split(":"))
            if step <= 0 or hi < lo:
                raise ValueError
            numbers = [round(lo + i * step, 9) for i in range(int((hi - lo) / step + 1e-9) + 1)]
        else:
            numbers = [float(x) for x in spec.split(",")]
    except ValueError:
        raise SystemExit(f"--grid {text!r}: values are V1,V2,... or LO:HI:STEP") from None
    kind = type(getattr(defaults, key))
    return key, list(dict.fromkeys(kind(x) for x in numbers))


def candidates(axes: dict[str, list[Any]], n_random: int | None = None, seed: int = 0) -> list[Changes]:
    """Every combination of the axes' values, or `n_random` of them drawn without repeats."""
    if not axes:
        return []
    sizes = [len(v) for v in axes.values()]
    total = 1
    for size in sizes:
        total *= size
    if n_random is None or n_random >= total:
        return [dict(zip(axes, combo)) for combo in itertools.product(*axes.values())]
    rng = random.Random(seed)
    picked: dict[tuple[int, ...], None] = {}
    while len(picked) < n_random:
        picked[tuple(rng.randrange(size) for size in sizes)] = None
    return [{k: axes[k][i] for k, i in zip(axes, index)} for index in picked]


def search(sessions: Sequence[ev.TruthSession], changes: Sequence[Changes], base: seg.Params = seg.Params(), *,
           session_root: Path | str, cache: ev.FeatureCache | None = None) -> list[Trial]:
    """One trial per candidate, the baseline (no changes) first. Candidates
    that leave the base parameters as they are count as the baseline."""
    cache = cache if cache is not None else ev.FeatureCache()
    trials: list[Trial] = []
    seen: set[seg.Params] = set()
    for change in [{}, *changes]:
        change = {k: v for k, v in change.items() if getattr(base, k) != v}
        params = dataclasses.replace(base, **change)
        if params in seen:
            continue
        seen.add(params)
        results = ev.run(sessions, params, session_root=session_root, cache=cache)
        trials.append(Trial(change, {s.folder: s.counts for s in results.sessions},
                            {s.folder: found_well(s) for s in results.sessions}))
    return trials


def found_well(session: ev.SessionResult) -> int:
    """How many golden regions have a proposal with IoU >= WELL_IOU. Region F
    takes a song as matched from IoU 0.5, so half a song can count; this does
    not move when a candidate only shifts a cut inside a split song."""
    proposals = [(p["start"], p["end"]) for p in session.predicted]
    return sum(1 for g in session.golden
               if any(ev.iou(p, (g["start"], g["end"])) >= WELL_IOU - 1e-9 for p in proposals))


def best(trials: Sequence[Trial], folders: Sequence[str] | None = None) -> Trial:
    """The winner over `folders`. With every candidate infeasible (the
    baseline misses a song too), the baseline."""
    keyed = [(key, t) for t in trials if (key := t.key(folders)) is not None]
    return max(keyed, key=lambda kt: kt[0])[1] if keyed else trials[0]  # max keeps the first of equals


@dataclass(frozen=True)
class Fold:
    held_out: str
    chosen: Trial    # the best over the other sessions


def leave_one_out(trials: Sequence[Trial]) -> list[Fold]:
    folders = list(trials[0].counts)
    if len(folders) < 2:
        return []
    return [Fold(f, best(trials, [g for g in folders if g != f])) for f in folders]


def held_out(folds: Sequence[Fold]) -> Trial:
    """Every session as scored with the parameters chosen without it: a
    trial of its own, to set against the baseline."""
    return Trial({}, {f.held_out: f.chosen.counts[f.held_out] for f in folds},
                 {f.held_out: f.chosen.well[f.held_out] for f in folds})


# --- report ------------------------------------------------------------------------------------

def describe(changes: Changes) -> str:
    return " ".join(f"{k}={v:g}" for k, v in changes.items()) or "(baseline)"


HEAD = ["F", "match", f"IoU>={WELL_IOU:g}", "pred", "split", "glued", "missed", "invent", "frag", "misb",
        "bound. F@5", "F@10", "start err", "end err"]


def cells(trial: Trial, folders: Sequence[str] | None = None) -> list[str]:
    m = trial.metrics(folders)
    r, b = m["regions"], m["boundaries"]
    well = sum(trial.well[f] for f in (trial.well if folders is None else folders))
    return [ev.fmt(r["f"], 3), str(r["matched"]), str(well),
            *(str(r[k]) for k in ("predicted", "split", "glued", "missed", "invented", "predicted_fragment",
                                  "predicted_misbounded")),
            ev.fmt(b["5"]["both"]["f"], 3), ev.fmt(b["10"]["both"]["f"], 3),
            ev.fmt(r["mean_start_error"], 1), ev.fmt(r["mean_end_error"], 1)]


def report(trials: Sequence[Trial], top: int = 10) -> str:
    baseline = trials[0]
    feasible = sorted(((key, i) for i, t in enumerate(trials) if (key := t.key()) is not None),
                      key=lambda ki: (ki[0], -ki[1]), reverse=True)
    lines = [f"{len(trials)} candidates ({len(feasible)} miss no golden region),"
             f" {len(baseline.counts)} session(s): {', '.join(baseline.counts)}", "",
             "all sessions (in sample), best first:"]
    rows = [["parameters", *HEAD], [describe({}), *cells(baseline)]]
    rows += [[describe(trials[i].changes), *cells(trials[i])] for _, i in feasible[:top] if i != 0]
    lines.append(ev.table(rows))

    folds = leave_one_out(trials)
    if not folds:
        return "\n".join([*lines, "", "leave one session out: needs at least two sessions"])
    lines += ["", "leave one session out: parameters chosen on the other sessions, scored on the one left out:"]
    rows = [["held out", "", "parameters", *HEAD]]
    for fold in folds:
        others = [f for f in baseline.counts if f != fold.held_out]
        rows += [[fold.held_out, "others, baseline", "", *cells(baseline, others)],
                 ["", "others, chosen", describe(fold.chosen.changes), *cells(fold.chosen, others)],
                 ["", "held out, baseline", "", *cells(baseline, [fold.held_out])],
                 ["", "held out, chosen", "", *cells(fold.chosen, [fold.held_out])]]
    rows += [["TOTAL", "held out, baseline", "", *cells(baseline)], ["", "held out, chosen", "", *cells(held_out(folds))]]
    lines.append(ev.table(rows))
    return "\n".join(lines)


def to_json(trials: Sequence[Trial], base: seg.Params, axes: dict[str, list[Any]]) -> dict[str, Any]:
    folds = leave_one_out(trials)
    return {
        "version": SEARCH_VERSION,
        "createdAt": datetime.now(UTC).isoformat(timespec="seconds"),
        "git": ev.git_state(),
        "pipeline": ev.pipeline_versions(),
        "base": dataclasses.asdict(base),
        "axes": axes,
        "sessions": list(trials[0].counts),
        "best": best(trials).changes,
        "folds": [{"heldOut": f.held_out, "chosen": f.chosen.changes,
                   "baseline": trials[0].metrics([f.held_out]), "metrics": f.chosen.metrics([f.held_out])}
                  for f in folds],
        "heldOut": held_out(folds).metrics() if folds else None,
        "trials": [{"changes": t.changes, "feasible": t.key() is not None, "total": t.metrics(),
                    "counts": t.counts, "well": t.well} for t in trials],
    }


# --- command line ---------------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="python -m livetrak_worker.tune",
        description="Search segmentation parameters against the golden sessions of a truth file,"
                    " with leave-one-session-out. Reads the truth file and the feature cache only.")
    ap.add_argument("--truth", type=Path, required=True, metavar="FILE", help="truth file written by evaluate --export")
    ap.add_argument("--session-root", type=Path, required=True, help="where the session folders are")
    ap.add_argument("--sessions", nargs="+", metavar="FOLDER", help="only these golden sessions; default: all")
    ap.add_argument("--grid", action="append", default=[], metavar="KEY=VALUES",
                    help="values to try for a parameter: V1,V2,... or LO:HI:STEP; repeatable (every combination)")
    ap.add_argument("--random", type=int, metavar="N", help="try N random combinations of the grid, not all of it")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--param", action="append", default=[], metavar="KEY=VALUE",
                    help="the parameters the search starts from, where not the defaults; repeatable")
    ap.add_argument("--top", type=int, default=10, help="how many candidates to print")
    ap.add_argument("--cache-dir", type=Path, help=f"feature cache; default: {ev.default_cache_dir()}")
    ap.add_argument("--out", type=Path, metavar="FILE", help="write every trial's counts to this JSON file")
    return ap


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    axes = dict(parse_axis(a) for a in args.grid)
    if not axes:
        raise SystemExit("give at least one --grid KEY=VALUES")
    base = ev.parse_params(args.param)
    sessions = ev.read_truth(args.truth).golden
    if args.sessions:
        unknown = sorted(set(args.sessions) - {s.folder for s in sessions})
        if unknown:
            raise SystemExit(f"not golden sessions in the truth: {', '.join(unknown)}")
        sessions = [s for s in sessions if s.folder in args.sessions]
    if not sessions:
        print("no golden sessions in the truth", file=sys.stderr)
        return 2
    cache = ev.FeatureCache(args.cache_dir or ev.default_cache_dir())
    trials = search(sessions, candidates(axes, args.random, args.seed), base,
                    session_root=args.session_root.expanduser(), cache=cache)
    print(report(trials, args.top))
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(to_json(trials, base, axes), ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"\nevery trial: {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
