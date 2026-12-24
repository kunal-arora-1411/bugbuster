"""BugBuster SDK for Python.

import bugbuster

bugbuster.init(project="orders-api")  # reads BUGBUSTER_API_KEY and BUGBUSTER_BACKEND_URL

From then on, every exception the app logs (through `logging` or Loguru) or does not catch is
reported. FastAPI, Django, Flask and Celery log their unhandled errors, so this covers them too.
`init(capture_logs=True)` also sends the app's ordinary log lines.
"""

from bugbuster._version import __version__
from bugbuster.client import capture_exception, capture_message, flush, init, shutdown
from bugbuster.context import note_downstream_response, trace_headers
from bugbuster.middleware import ASGIMiddleware, DjangoMiddleware, WSGIMiddleware

__all__ = [
    "ASGIMiddleware",
    "DjangoMiddleware",
    "WSGIMiddleware",
    "__version__",
    "capture_exception",
    "capture_message",
    "flush",
    "init",
    "note_downstream_response",
    "shutdown",
    "trace_headers",
]
