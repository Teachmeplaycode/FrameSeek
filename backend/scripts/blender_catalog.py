"""Compatibility entry for scripts.preparation.blender_catalog."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "blender_catalog")
