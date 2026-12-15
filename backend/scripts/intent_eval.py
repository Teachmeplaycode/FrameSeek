"""Compatibility entry for scripts.evaluation.intent_eval."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "intent_eval")
