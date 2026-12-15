"""Compatibility entry for scripts.evaluation.step_eval."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "step_eval")
