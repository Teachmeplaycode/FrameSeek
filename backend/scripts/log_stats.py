"""Compatibility entry for scripts.operations.log_stats."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "log_stats")
