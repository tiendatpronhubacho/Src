# install the apport exception handler if available
try:
    import apport_python_hook
except ImportError:
    pass
else:
    apport_python_hook.install()

# Managed Python CPU worker policy.
# BEGIN deepseeknb bounded Python process pools (append to sitecustomize.py).
# Keep physical CPU discovery and unrelated process/thread APIs unchanged.
def _deepseeknb_install_worker_guard():
    import sys
    import functools
    import importlib.machinery

    limit = 2
    marker = "_deepseeknb_worker_guard_v1"
    targets = ("multiprocessing.pool", "concurrent.futures.process")

    def bounded(value):
        # Preserve invalid/non-integer arguments for the standard library to
        # reject with its original error. bool keeps its existing semantics.
        if value is None:
            return limit
        if type(value) is int and value > limit:
            return limit
        return value

    def patch(module):
        if module.__name__ == targets[0]:
            cls = module.Pool
            if getattr(cls.__init__, marker, False):
                return
            original = cls.__init__

            @functools.wraps(original)
            def pool_init(self, processes=None, *args, **kwargs):
                # ThreadPool inherits Pool.__init__; leave its threads alone.
                if not isinstance(self, module.ThreadPool):
                    processes = bounded(processes)
                return original(self, processes, *args, **kwargs)

            setattr(pool_init, marker, True)
            cls.__init__ = pool_init
        elif module.__name__ == targets[1]:
            cls = module.ProcessPoolExecutor
            if getattr(cls.__init__, marker, False):
                return
            original = cls.__init__

            @functools.wraps(original)
            def executor_init(self, max_workers=None, *args, **kwargs):
                # Preserve Windows' own upper-bound validation as well.
                windows_invalid = (sys.platform == "win32"
                                   and type(max_workers) is int
                                   and max_workers > 61)
                if not windows_invalid:
                    max_workers = bounded(max_workers)
                return original(self, max_workers, *args, **kwargs)

            setattr(executor_init, marker, True)
            cls.__init__ = executor_init

    class Loader:
        def __init__(self, original):
            self.original = original

        def create_module(self, spec):
            method = getattr(self.original, "create_module", None)
            return method(spec) if method else None

        def exec_module(self, module):
            self.original.exec_module(module)
            patch(module)

        def __getattr__(self, name):
            return getattr(self.original, name)

    class Finder:
        _deepseeknb_worker_guard_v1 = True

        def find_spec(self, fullname, path=None, target=None):
            if fullname not in targets:
                return None
            spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
            if spec is not None and spec.loader is not None:
                spec.loader = Loader(spec.loader)
            return spec

    if not any(getattr(finder, marker, False) for finder in sys.meta_path):
        sys.meta_path.insert(0, Finder())
    for name in targets:
        module = sys.modules.get(name)
        if module is not None:
            patch(module)


_deepseeknb_install_worker_guard()
del _deepseeknb_install_worker_guard
# END deepseeknb bounded Python process pools.
