"""Compatibility entry for scripts.motionbench.calibrate."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "calibrate")
