"""Compatibility entry for scripts.operations.check_links."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "check_links")
