# BugBuster SDK for Python

Reports your app's errors, and its logs if you like, to [BugBuster](https://github.com/kunal-arora-1411/Debuginator/blob/main/README.md). One call covers FastAPI, Django, Flask,
Celery and plain scripts, with no adapter to install for each. Add a middleware, and it follows
each request too.

- **Python 3.10 or newer.** No dependencies.
- Uses the same backend, Agent, dashboard and email alerts as the Node SDK.

## Set it up

Install it:

```bash
pip install bugbuster-sdk
```

Call `init` once at startup, **after** your app sets up its logging:

```python
import bugbuster

bugbuster.init(project="orders-api")
```

| Framework | Where to put it |
|---|---|
| FastAPI, Flask | Where you create `app` |
| Django | The end of `settings.py`, after `LOGGING` |
| Celery | Where you create the Celery app |

Then set these on the server:

| Variable | |
|---|---|
| `BUGBUSTER_API_KEY` | Your organization's API key. **Without it, nothing is reported**, so leave it unset on your own machine and in tests. |
| `BUGBUSTER_BACKEND_URL` | Your BugBuster address, such as `https://bugbuster.example.com` |
| `BUGBUSTER_ENVIRONMENT` | Optional; `production` by default |
| `BUGBUSTER_RELEASE` | Optional; your version or commit |

To check that it works, run this somewhere in your app, and look in the dashboard a few seconds
later. If nothing is there, pass `debug=True` to `init` to see why.

```python
import bugbuster

bugbuster.capture_message("Testing BugBuster")
```

## What gets reported

Python frameworks log the errors your code does not handle, so the SDK listens to the logs, both
Python's own `logging` and [Loguru](https://github.com/Delgan/loguru). It also sees errors that
end a script or a thread.

| In your app | What you see |
|---|---|
| `logger.exception("...")`, or an unhandled error in a framework | The error, with its traceback |
| `logger.error("...")` inside an `except` block | The same |
| `logger.error("...")` anywhere else | Nothing, because it is a log line. `capture_log_messages=True` reports it, grouped by the line that logged it. |
| An error that ends a script or a thread | The error, with its traceback |
| An error logged twice, such as by you and then by the framework | Counted once |
| An error logged, then wrapped with `raise ... from error` and logged again | Counted as two |
| Warnings and below | Nothing, unless you [send your logs](#sending-your-logs) |
| An error that you catch and do not log | Nothing, unless you report it yourself |

Every 5 seconds, the SDK sends how many times each error happened, with one example of it: the
first in that time. Its role is `first`, which the dashboard shows as "First seen".

To report one yourself:

```python
try:
    charge(order)
except PaymentError as error:
    bugbuster.capture_exception(error)

bugbuster.capture_message("Stock is running low")
```

## Sending your logs

To also see everything your app logs in the dashboard's Logs page, warnings and ordinary messages
included:

```python
bugbuster.init(project="orders-api", capture_logs=True)
```

| `capture_logs` | What is sent |
|---|---|
| `False` (default) | No log lines, only errors |
| `"ERROR"` | Error lines |
| `"WARNING"` | Warnings and above |
| `True` or `"INFO"` | Info and above |
| `"DEBUG"` | Everything |

- **Each line is sent as it is**, not counted together the way errors are. An error that is logged
  shows up in both places: as an issue, and as a line.
- **Extra data comes along:** `logger.info("paid", extra={"order": 42})`, or Loguru's `bind`.
  Values whose names look secret, such as `password` or `api_key`, are hidden.
- **Nothing below your app's own level is sent.** Python shows only warnings and above until you
  change that, for example with `logging.basicConfig(level="INFO")`.
- **Think about privacy first:** log lines can hold your users' data. See the next section.

## Following requests

Add the middleware for your framework, and each error and log line from a request carries the
request's trace id, so the dashboard can show everything one request did. Errors are also counted
by route, such as `GET /orders/{order_id}`, which the dashboard shows as the issue's endpoints.

| Framework | Add |
|---|---|
| FastAPI, Starlette | `app.add_middleware(bugbuster.ASGIMiddleware)` |
| Flask | `app.wsgi_app = bugbuster.WSGIMiddleware(app.wsgi_app)` |
| Django | `"bugbuster.DjangoMiddleware"`, first in `MIDDLEWARE`. Works under WSGI and ASGI. |
| Any other ASGI or WSGI app | `app = bugbuster.ASGIMiddleware(app)`, or `bugbuster.WSGIMiddleware(app)` |

The middleware does nothing until `init` turns reporting on, so the order of the two does not
matter. Its options, such as `log_requests` below, are therefore set on `init`, where the Node
SDK has them on its middleware. Your app's responses are not changed, except for the header
described below.

- **An error that escapes your app** is reported, then raised again for the server to answer as
  it always does.
- **A 5xx answered while an error is being handled**, such as FastAPI's answer to
  `raise HTTPException(503)` or an exception handler's, is reported as that error.
- **A 5xx response with no error reported**, such as one your code returns itself, is reported as
  `HandledHttpError:GET:/orders/{order_id}`, one issue per method and route. A
  `capture_message` does not count as the error. For a path that answers 5xx on purpose, such as
  a health check, list it in `ignore_paths`, and its 5xx responses are not reported. An error
  that escapes your app is still reported, on those paths too.
- **A request from another service** that sends a [`traceparent`](https://www.w3.org/TR/trace-context/)
  header keeps that service's trace id, so the two services' errors and lines are found together.
  An `X-Request-Id` header is used the same way.

### Request logs

To also send a log line per request, `GET /orders/42 200 12.5ms`, with its method, path, route,
status and duration:

```python
bugbuster.init(project="orders-api", log_requests=True, ignore_paths=["/healthz"])
```

Requests answered with 4xx are logged as warnings, and 5xx as errors. The part of a URL after the
`?` is never sent. If you also set `capture_logs`, its level applies to these lines too.

On a busy service, group them instead, the way errors are:

```python
bugbuster.init(project="orders-api", log_requests="group")
```

Every 5 seconds, each route then sends how many requests it had, their status codes and how long
they took, which the dashboard turns into percentiles. Only some requests keep their own line:
every one that failed (a 5xx, or one that reported an error), every one slower than
`slow_request_ms` (1 second by default), and the first, last and three slowest of each route.

### Between services

When one of your services calls another, pass the request's trace on, so the other service's
errors and lines join this request's:

```python
response = httpx.get(url, headers=bugbuster.trace_headers())
bugbuster.note_downstream_response(response)
```

`note_downstream_response` takes a response from httpx, requests, aiohttp or urllib (for urllib,
the `HTTPError` it raises for a 5xx). When the other service failed, its middleware named its
error in an `X-BB-Cause` header, and this tells BugBuster that the errors this request reports
afterwards were caused by it. The dashboard then shows the issue as caused by the other service's.
The header goes to any caller that sends a `traceparent` header, which can include a browser
whose JavaScript adds one, and it names your errors' fingerprints. For a service the public can
reach, turn it off with `cause_header=False`.

## Privacy

Emails, card numbers, API keys, bearer tokens, and passwords in URLs are hidden before anything is
sent; in log lines, so is the part of a URL after the `?`. The values of variables, request bodies
and headers are never sent. Ordinary log lines are not either, unless you ask for them.

Error messages are sent, and they can contain anything. If yours may hold private data, leave every
message and log line out; error types and tracebacks are still sent:

```python
bugbuster.init(project="clinic-api", include_messages=False)
```

Or decide error by error (log lines do not go through this). Return the event, changed or not, or `None` to send nothing. The message
is usually repeated at the end of `stacktrace`:

```python
def before_send(event):
    if event["type"] == "myapp.PatientError":
        return None
    return event


bugbuster.init(project="clinic-api", before_send=before_send)
```

## Options

| `init` option | Default | |
|---|---|---|
| `project` | required | This service's name in the dashboard |
| `api_key`, `backend_url`, `environment`, `release` | the variables above | |
| `capture_log_messages` | `False` | `True` also reports errors that are logged without an exception |
| `capture_logs` | `False` | `True` also [sends your logs](#sending-your-logs) |
| `ignore_loggers` | none | Logger names to ignore, such as `["celery.beat"]` |
| `in_app_include` | none | Your own packages, such as `["orders"]`, if you install your app with `pip install`. See below. |
| `in_app_exclude` | none | Packages inside your app that are not your code, such as a copied-in library |
| `include_messages` | `True` | `False` leaves out every error message and log line, request lines included |
| `before_send` | none | Change or drop each error before it is sent |
| `log_requests` | `False` | With the [middleware](#following-requests), `True` sends a line per request, and `"group"` counts per route |
| `ignore_paths` | none | Paths left out of request logs, and whose 5xx responses are not reported as errors, such as `["/healthz"]`. An error that escapes the app is still reported. |
| `slow_request_ms` | `1000` | With `log_requests="group"`, requests at least this slow keep their line |
| `cause_header` | `True` | Name the error in an `X-BB-Cause` header on a 5xx answered to a caller that sent a `traceparent` |
| `listen` | `True` | `False` reports only what you capture yourself |
| `agent_socket_path` | `/var/run/bugbuster/agent.sock` | Where the BugBuster Agent listens, if there is one |
| `debug` | `False` | Print the SDK's own problems to stderr |

The SDK tells your code from libraries' by where it is: anything under `site-packages` counts as a
library. It groups errors by your own lines, and the dashboard shows the line of yours where each
one happened. If you install your app with `pip install .`, as many Docker images do, your code is
in `site-packages` too, so name its packages in `in_app_include`. Changing either option changes
how some errors are grouped, so they may show up once as new issues. Both take module names, as
in `import`: a name that isn't one, such as `my-app`, turns reporting off, as a wrong backend URL
does, and `init` says why on stderr.

There are two more functions. `bugbuster.flush()` sends everything now, for serverless functions;
it waits at most 2 seconds, or `flush(timeout=...)`. `bugbuster.shutdown()` does the same and stops,
which happens by itself when your app exits. `trace_headers()` and `note_downstream_response()` are
described in [Between services](#between-services).

## What it costs your app

Errors are counted in memory and sent every 5 seconds by a background thread, so your app never
waits. A repeated error takes about 0.04 ms. Log lines cost nothing measurable, or about 0.01 ms
each if you send them; they go out every second, or at once when 512 KB is waiting. Memory is
capped at 8 MB for errors, past which new ones are counted together as one issue, and at 4 MB for
log lines, past which they are dropped and counted. If BugBuster is down, both are dropped and
counted.

The middleware adds about 4 microseconds to each request on your app's thread. With
`log_requests`, the finished request is handed to the background thread, which builds its line
there, at 10 to 20 microseconds a line, or counts it in its route, at about 1 microsecond. At most
100,000 finished requests wait for it; past that, they are dropped and counted.

## Good to know

- **Disabled loggers:** `logging.config.dictConfig` disables the loggers that already exist, unless
  you pass `"disable_existing_loggers": False`. A disabled logger logs nothing, so the SDK sees
  nothing either.
- **asyncio:** if you call `set_exception_handler`, report the error from your handler.
- **multiprocessing workers:** call `init` at the top level of a file, not under
  `if __name__ == "__main__":`. On Windows, on macOS, and on Linux from Python 3.14, workers start
  fresh by default, so they skip what is under it and would report nothing.
- **multiprocessing errors:** an error that ends a `Process` is printed but not logged, so log it
  or report it yourself.
- **Loguru:** `logger.remove()` removes the SDK's listener as well, so call `init` after it.
- **uWSGI:** start it with `--enable-threads`, or the background thread cannot run.
- **Other ASGI servers:** the SDK sends what is left when Uvicorn stops, alone or under Gunicorn.
  Hypercorn, Granian and Daphne are not covered yet, so errors from the last seconds before they
  stop may be lost. Call `bugbuster.flush()` from your app's shutdown handler to send them.
- **`X-BB-Cause` and FastAPI:** Starlette answers an error that nothing handled from outside the
  middleware you add with `add_middleware`, where the header cannot be added. To send it for those
  errors too, wrap the whole app instead: `app = bugbuster.ASGIMiddleware(app)`, after adding
  your routes.
- **Uvicorn's own access log:** with `capture_logs` and `log_requests` both on, each request is
  logged twice. Pass `ignore_loggers=["uvicorn.access"]` to keep only BugBuster's line, which has
  the route and the trace id.
- **Not followed:** WebSocket connections, and threads that your code starts during a request
  (asyncio tasks are). Loguru with `enqueue=True` logs from its own thread, so its lines carry no
  trace id.
- **Not instrumented:** HTTP clients. Pass `trace_headers()` to each call yourself.
- **Routes:** FastAPI does not record a route for what is mounted without its own routes, such as
  `StaticFiles`; those requests are counted under `<unmatched>`, like those that match no route.
  Under Django, a request's duration ends when the view returns, before a streamed body is sent.

## Working on the SDK

With [uv](https://docs.astral.sh/uv/) installed, from `sdks/python`:

```bash
uv sync
uv run pytest
uv run ruff check . && uv run ruff format --check . && uv run mypy
```

The tests for forking, Uvicorn, Gunicorn and Celery do not run on Windows; CI runs them.

| File | Job |
|---|---|
| `client.py` | The public functions, and the client that ties the rest together |
| `middleware.py`, `context.py` | Follow each request, and pass its trace on to other services |
| `routes.py` | Request logs: a line per request, or counted per route |
| `listeners/` | Where errors and log lines come from: `logging`, Loguru, and errors nothing catches |
| `stack.py` | Reads tracebacks and calculates fingerprints |
| `grouping.py` | Counts repeats of the same error |
| `logs.py`, `fields.py` | Hold log lines until they are sent, and make their extra data safe to send |
| `formatting.py`, `redact.py` | Turn an error into text, with private data taken out |
| `wire.py` | The format that is sent. Must match [`packages/types`](https://github.com/kunal-arora-1411/Debuginator/blob/main/packages/types) |
| `transport.py` | Sends it, over HTTPS or through the Agent |
| `workers.py` | Sends what is left when Uvicorn, or a multiprocessing or Celery worker, stops |

Rules shared with the other SDKs are in [`sdks/contract`](https://github.com/kunal-arora-1411/Debuginator/blob/main/sdks/contract).

## Releasing

1. Change the version in `src/bugbuster/_version.py`, and merge that to `main`.
2. Tag that commit `python-v` plus the version, and push the tag:

   ```bash
   git tag python-v0.1.0
   git push origin python-v0.1.0
   ```

The [publish workflow](https://github.com/kunal-arora-1411/Debuginator/blob/main/.github/workflows/publish-python.yml)
checks that the tag matches the version, runs the tests, builds the package and publishes it to
PyPI as `bugbuster-sdk`.
