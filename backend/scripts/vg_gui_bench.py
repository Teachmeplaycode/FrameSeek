"""Compatibility entry for scripts.evaluation.vg_gui_bench."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "vg_gui_bench")
