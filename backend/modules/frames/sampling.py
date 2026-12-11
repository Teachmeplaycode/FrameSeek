"""How densely an import samples a video: keyframes, shot fill and the on-screen text rate.

Four presets, chosen on the import screen, plus optional overrides from its "高级" panel:

  auto      48–128 keyframes scaled by duration, shot fill up to 1 hour (#214)
  quick     32 keyframes, no shot fill
  standard  48–64 keyframes, a frame for every shot up to 128
  fine      64–128 keyframes (about one a second), shot fill up to 256

More keyframes reduce blind spots on 10–60 min tutorials while keeping multi-hour lectures bounded;
the agent looks closer on demand (view_frames, replay), and a question still sends at most
LLM_MAX_IMAGES frames. Whole-video OCR requires an explicit positive rate. The plan is saved with
the session (video.extra["sampling"]) for retries.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass

from .job import frame_count

MAX_FRAMES = 256
OCR_RATES = (0, 0.5, 1, 2)  # frames per second read for on-screen text; 0 = off
SHORT_VIDEO = 360           # <= 6 min: 48 uniform keyframes + full shot fill up to 128
MID_VIDEO = 1200            # 6–20 min: 64–80 uniform keyframes + bounded shot fill
LONG_VIDEO = 3600           # 20–60 min: 80–128 uniform keyframes + lightweight shot fill; > 1h skips shot scan


@dataclass
class Plan:
    preset: str
    frames: int       # uniform keyframes
    shots: bool       # add a keyframe for every shot the uniform pass missed
    cap: int          # keyframes in all once shots are filled
    ocr_fps: float = 0  # on-screen text rate; 0 = not read

    ocr_mode: str = "server"  # old API clients retain server processing
    swarm: bool = False       # frontend Swarm mode switch at import time

    def as_dict(self) -> dict:
        out = asdict(self)
        if not self.swarm:
            out.pop("swarm", None)
        return out


def _auto_plan(duration: float) -> Plan:
    """Smoothly scale uniform keyframes (48 -> 128) and keep lightweight shot fill up to 1 hour (#214)."""
    if duration <= SHORT_VIDEO:
        return Plan("auto", 48, True, 128)
    if duration <= MID_VIDEO:
        frames = min(80, max(64, round(duration / 15)))
        return Plan("auto", frames, True, min(128, frames + 24))
    if duration <= LONG_VIDEO:
        frames = min(128, max(80, round(duration / 25)))
        return Plan("auto", frames, True, min(144, frames + 24))
    return Plan("auto", 128, False, 128)


def _preset(name: str, duration: float) -> Plan:
    if name == "auto":
        return _auto_plan(duration)
    if name == "quick":
        return Plan("quick", 32, False, 32)
    if name == "fine":
        n = min(128, max(64, round(duration))) if duration > 0 else 64
        return Plan("fine", n, True, MAX_FRAMES)
    return Plan("standard", frame_count(duration), True, 128)


def plan(spec: dict | None, duration: float) -> Plan:
    """The preset named in `spec` (default auto) with any valid overrides applied:
    frames 8–256, shots true/false, ocr_fps one of OCR_RATES. Anything else is ignored."""
    spec = spec or {}
    p = _preset(str(spec.get("preset") or "auto"), duration)
    if spec.get("ocr_mode") in {"hybrid", "local", "server"}:
        p.ocr_mode = spec["ocr_mode"]
    try:
        if spec.get("frames") not in (None, ""):
            p.frames = max(8, min(MAX_FRAMES, int(spec["frames"])))
    except (TypeError, ValueError):
        pass
    if isinstance(spec.get("shots"), bool):
        p.shots = spec["shots"]
    try:
        rate = float(spec["ocr_fps"]) if spec.get("ocr_fps") not in (None, "") else None
    except (TypeError, ValueError):
        rate = None
    if rate in OCR_RATES:
        p.ocr_fps = rate
    if isinstance(spec.get("swarm"), bool):
        p.swarm = spec["swarm"]
    p.cap = max(p.frames, p.cap) if p.shots else p.frames
    return p


def saved(video) -> dict:
    """The plan a session was imported with (empty for sessions from before presets)."""
    return (getattr(video, "extra", None) or {}).get("sampling") or {}


def preserve(original, refreshed):
    """Refreshing signed stream URLs must not replace the import's user-selected plan."""
    spec = saved(original)
    if spec:
        refreshed.extra["sampling"] = dict(spec)
    return refreshed
