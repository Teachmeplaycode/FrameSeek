"""Run a named backend tool without loading unrelated tools or their dependencies."""
if __package__:
    from ._entry import main
else:
    from _entry import main

if __name__ == "__main__":
    main()
