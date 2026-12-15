"""Compatibility entry for scripts.evaluation.benchmark_recognition."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "benchmark_recognition")
