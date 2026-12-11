"""The two thresholds of song identification, in one place.

Both were chosen on the three golden sessions they were then scored on
(README, "How thin this is"), so they are expected to move. That is why a
suggestion is stored with the confidence as measured and the threshold next
to it (`region_suggestions.confidence`, `.min_confidence`,
`.thresholds_version`): changing a number here, or overriding it in the
environment, takes effect when the suggestions are computed again, which
needs no audio.
"""

from __future__ import annotations

import os
from dataclasses import dataclass

# Bump when a default below changes.
#  1: December 2026, in sample on three golden sessions (61 takes of 10 songs)
THRESHOLDS_VERSION = 1

# A region whose confidence (the median, over its windows, of the best cosine
# to a window of the guessed song) is at least this is suggested as that
# song. Kept 95% of the takes of known songs in sample, 89% held out.
KNOWN_MIN_CONFIDENCE = 0.984

# Unnamed regions are joined into a group while the mean set similarity
# between the groups' members is at least this. Pair F 0.88 in sample; usable
# between about 0.965 and 0.975 only.
GROUP_MIN_SIMILARITY = 0.973


@dataclass(frozen=True)
class Thresholds:
    version: int = THRESHOLDS_VERSION
    known_min_confidence: float = KNOWN_MIN_CONFIDENCE
    group_min_similarity: float = GROUP_MIN_SIMILARITY

    @staticmethod
    def from_env() -> Thresholds:
        """`IDENTIFY_MIN_CONFIDENCE` and `GROUP_MIN_SIMILARITY` override the defaults."""
        def number(name: str, default: float) -> float:
            raw = os.environ.get(name)
            if not raw:
                return default
            value = float(raw)
            if not 0.0 <= value <= 1.0:
                raise SystemExit(f"{name}={raw}: expected a number between 0 and 1")
            return value

        return Thresholds(
            known_min_confidence=number("IDENTIFY_MIN_CONFIDENCE", KNOWN_MIN_CONFIDENCE),
            group_min_similarity=number("GROUP_MIN_SIMILARITY", GROUP_MIN_SIMILARITY),
        )
