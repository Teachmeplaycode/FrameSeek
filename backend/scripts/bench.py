"""Compatibility entry for scripts.motionbench.bench."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "bench")
