"""Learning recommendations. Callers supply only the learner's authorized video hits."""

from .diagnosis import Attempt, diagnose
from .recommendations import recommend, transcript_candidates, video_candidates

__all__ = ["Attempt", "diagnose", "recommend", "transcript_candidates", "video_candidates"]
