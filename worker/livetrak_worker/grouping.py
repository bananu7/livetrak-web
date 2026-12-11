"""Grouping regions that are takes of the same song, without knowing the song.

Like grouping faces in a photo library: nothing says which song a region is,
only that it is the same one as some others. Pure functions over the
regions' window vectors (`windows.SessionWindows`); no labels are used
except by the scores at the end, which compare a grouping with the truth.

Two ways to compare regions:

 - `mean_similarity`: each region is one vector, the mean of its unit-length
   windows; regions are compared by cosine. Cheap, and all a vector index
   needs is one row per region.
 - `set_similarity`: each window of one region finds its best match among the
   other's windows; the mean of those, taken both ways and averaged. Two
   takes match section by section (a verse with a verse) rather than as two
   blurred averages, and a partial take is not penalised for the sections it
   lacks, which is why this one is the default.

`cluster` is average-linkage agglomerative clustering on the similarity
matrix, stopped at a threshold: two groups are joined while the mean
similarity between their members is at least `threshold`.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence

import numpy as np

from .fingerprints import unit


def region_vector(windows: np.ndarray) -> np.ndarray:
    """The mean of the region's windows, each scaled to length 1 first."""
    return unit(unit(windows).mean(axis=0))


def mean_similarity(regions: Sequence[np.ndarray]) -> np.ndarray:
    v = np.stack([region_vector(r) for r in regions])
    return v @ v.T


def set_similarity(regions: Sequence[np.ndarray], checkpoint: Callable[[], None] | None = None) -> np.ndarray:
    """`checkpoint`, if given, is called once per region (a job's heartbeat)."""
    units = [unit(r) for r in regions]
    n = len(units)
    out = np.eye(n)
    for i in range(n):
        if checkpoint is not None:
            checkpoint()
        for j in range(i + 1, n):
            sims = units[i] @ units[j].T
            out[i, j] = out[j, i] = 0.5 * (sims.max(axis=1).mean() + sims.max(axis=0).mean())
    return out


def centered(regions: Sequence[np.ndarray]) -> list[np.ndarray]:
    """The regions' windows with the mean window of all of them taken off:
    what every region shares (the room, the instruments) no longer makes
    them alike."""
    units = [unit(r) for r in regions]
    mean = np.concatenate(units).mean(axis=0)
    return [u - mean for u in units]


def cluster(similarity: np.ndarray, threshold: float) -> np.ndarray:
    """A group number per region (0, 1, ... in order of first appearance)."""
    n = len(similarity)
    groups: list[list[int]] = [[i] for i in range(n)]
    link = similarity.astype(np.float64).copy()   # mean similarity between groups
    np.fill_diagonal(link, -np.inf)
    alive = np.ones(n, dtype=bool)
    while alive.sum() > 1:
        masked = np.where(alive[:, None] & alive[None, :], link, -np.inf)
        a, b = np.unravel_index(np.argmax(masked), masked.shape)
        if masked[a, b] < threshold:
            break
        na, nb = len(groups[a]), len(groups[b])
        link[a, :] = link[:, a] = (na * link[a, :] + nb * link[b, :]) / (na + nb)
        link[a, a] = -np.inf
        groups[a] += groups[b]
        alive[b] = False
    labels = np.zeros(n, dtype=np.int64)
    for i in np.flatnonzero(alive):
        labels[groups[i]] = min(groups[i])
    seen: dict[int, int] = {}
    return np.array([seen.setdefault(int(x), len(seen)) for x in labels], dtype=np.int64)


# --- scores against the truth -------------------------------------------------------------

def pair_scores(groups: Sequence[int], truth: Sequence[int | None]) -> dict[str, float | int | None]:
    """Over every pair of regions: a pair is *true* when both are takes of the
    same song (`truth` is the song, None for a region that is no song: such a
    region belongs with nothing), *predicted* when both are in one group."""
    n = len(groups)
    both = predicted = true = 0
    for i in range(n):
        for j in range(i + 1, n):
            same_truth = truth[i] is not None and truth[i] == truth[j]
            same_group = groups[i] == groups[j]
            both += same_truth and same_group
            predicted += same_group
            true += same_truth
    p = both / predicted if predicted else None
    r = both / true if true else None
    f = None if p is None or r is None else (2 * p * r / (p + r) if p + r else 0.0)
    return {"pairs": both, "predicted": predicted, "true": true, "precision": p, "recall": r, "f": f}


def adjusted_rand(groups: Sequence[int], truth: Sequence[int | None]) -> float:
    """Adjusted Rand index; each region that is no song counts as a class of its own."""
    classes = [t if t is not None else -1 - i for i, t in enumerate(truth)]
    n = len(groups)

    def pairs(x: np.ndarray) -> float:
        return float((x * (x - 1) / 2).sum())

    _, gi = np.unique(np.asarray(groups), return_inverse=True)
    _, ci = np.unique(np.asarray(classes), return_inverse=True)
    table = np.zeros((gi.max() + 1, ci.max() + 1))
    np.add.at(table, (gi, ci), 1)
    together = pairs(table)
    a, b = pairs(table.sum(axis=1)), pairs(table.sum(axis=0))
    expected = a * b / (n * (n - 1) / 2) if n > 1 else 0.0
    most = (a + b) / 2
    return (together - expected) / (most - expected) if most != expected else 1.0


def song_group(groups: Sequence[int], members: Sequence[int]) -> dict[str, float | int]:
    """How one song's takes (`members`: their positions) came out: the group
    holding most of them, the share of the takes in it (`recall`), and the
    share of that group that is this song (`purity`)."""
    of_song = np.asarray(groups)[list(members)]
    values, counts = np.unique(of_song, return_counts=True)
    best = int(values[np.argmax(counts)])
    size = int((np.asarray(groups) == best).sum())
    return {"takes": len(members), "in_group": int(counts.max()), "group_size": size,
            "recall": float(counts.max() / len(members)), "purity": float(counts.max() / size)}
