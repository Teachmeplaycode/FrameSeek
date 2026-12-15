"""Compatibility entry for scripts.evaluation.context_terms_eval."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "context_terms_eval")
