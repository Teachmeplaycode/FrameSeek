"""Compatibility entry for scripts.preparation.factcheck_draft."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "factcheck_draft")
