"""Compatibility entry for scripts.evaluation.eval_study_verification."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "eval_study_verification")
