"""Middleware that follows each request, for ASGI apps (FastAPI, Starlette, Django under ASGI),
WSGI apps (Flask), and Django.

While a request is handled, the errors and log lines captured carry its trace id, and errors are
counted by its route. An error that escapes the app is reported, and then raised again, so the
response is whatever it would have been. With `init(log_requests=...)`, each request is also
logged. As the Node SDK's requestHandler (packages/sdk-node/src/integrations/express.ts).

Each does as little as it can on the app's thread: it reads two headers, makes two ids, and, at
the end, hands the finished request to the background thread.

Does nothing until `bugbuster.init` has turned reporting on, so it can be added before `init`.
"""

from __future__ import annotations

import contextlib
import sys
import time
from collections.abc import Awaitable, Callable, Iterable, Iterator, MutableMapping
from typing import Any

from bugbuster import client as client_module
from bugbuster import context
from bugbuster.context import RequestContext

HEADER_CAUSE = "X-BB-Cause"

Scope = MutableMapping[str, Any]
Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

StartResponse = Callable[..., Any]
WSGIApp = Callable[[dict[str, Any], StartResponse], Iterable[bytes]]


class ASGIMiddleware:
    """For FastAPI and Starlette: `app.add_middleware(bugbuster.ASGIMiddleware)`.

    For any other ASGI app, wrap it: `application = bugbuster.ASGIMiddleware(application)`.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        client = client_module._client
        if client is None or scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        started = time.perf_counter_ns()
        headers = dict(scope.get("headers") or ())
        traceparent = headers.get(b"traceparent")
        request_id = headers.get(b"x-request-id")
        request = context.start(
            scope.get("method") or "GET",
            scope.get("path") or "/",
            None if traceparent is None else traceparent.decode("latin-1"),
            None if request_id is None else request_id.decode("latin-1"),
            _starlette_route,
            scope,
            started,
        )

        async def send_and_note(message: Message) -> None:
            kind = message["type"]
            if kind == "http.response.start":
                request.status = status = message["status"]
                if status >= 500:
                    message = _answering_5xx(client, request, message)
            await send(message)
            if kind == "http.response.body" and not message.get("more_body", False):
                # Answered. Starlette runs the response's background tasks after this.
                request.ended_ns = time.perf_counter_ns()

        token = context.current.set(request)
        try:
            await self.app(scope, receive, send_and_note)
        except Exception as error:
            client.capture_exception(error)
            if not request.status:
                request.status = 500  # what the server answers in its place
            raise
        finally:
            context.current.reset(token)
            if request.status:  # zero if the client went away before an answer
                client.finish_request(request, request.status)


def _answering_5xx(
    client: client_module.Client, request: RequestContext, message: Message
) -> Message:
    try:
        # A 5xx sent from an `except` block, as Starlette sends one for an HTTPException, from an
        # exception handler, or from ServerErrorMiddleware, is about the error being handled.
        client.answering_5xx(request, sys.exc_info()[1])
        cause = client.cause_of(request)
        if cause is None:
            return message
        headers = list(message.get("headers") or ())
        if any(name.lower() == b"x-bb-cause" for name, _ in headers):
            return message
        headers.append((b"x-bb-cause", cause.encode("ascii")))
        return {**message, "headers": headers}
    except Exception:  # never let reporting break the response
        return message


def _starlette_route(scope: Scope) -> str | None:
    """The route Starlette (and so FastAPI) matched, from `scope["route"]`, with the paths of any
    `Mount` it is under: "/orders/{order_id}"."""
    route = scope.get("route")
    if route is None:
        return None
    # A Mount records the app's root path before it, and adds the part of the path it matched.
    prefix = ""
    if "app_root_path" in scope:
        root_path, app_root = scope.get("root_path", ""), scope["app_root_path"]
        if root_path.startswith(app_root):
            prefix = root_path[len(app_root) :]
    if hasattr(route, "routes"):  # a Mount whose app is not a router, such as StaticFiles
        return prefix + "/{path}"
    path = getattr(route, "path_format", None) or getattr(route, "path", None)
    return prefix + path if isinstance(path, str) else None


class WSGIMiddleware:
    """For Flask: `app.wsgi_app = bugbuster.WSGIMiddleware(app.wsgi_app)`.

    For any other WSGI app, wrap it: `application = bugbuster.WSGIMiddleware(application)`.
    For Django, use DjangoMiddleware instead, which knows the route.
    """

    def __init__(self, app: WSGIApp) -> None:
        self.app = app

    def __call__(self, environ: dict[str, Any], start_response: StartResponse) -> Iterable[bytes]:
        client = client_module._client
        if client is None:
            return self.app(environ, start_response)

        started = time.perf_counter_ns()
        request = context.start(
            environ.get("REQUEST_METHOD") or "GET",
            (environ.get("SCRIPT_NAME") or "") + (environ.get("PATH_INFO") or "/"),
            environ.get("HTTP_TRACEPARENT"),
            environ.get("HTTP_X_REQUEST_ID"),
            _flask_route,
            environ,
            started,
        )

        def start_and_note(status: str, headers: list[tuple[str, str]], *exc_info: Any) -> Any:
            # Now, while the app still has its request: Flask lets go of it once it has answered.
            request.matched_route()
            try:
                request.status = code = int(status[:3])
                if code >= 500:
                    error = exc_info[0][1] if exc_info and exc_info[0] else sys.exc_info()[1]
                    client.answering_5xx(request, error)
                    cause = client.cause_of(request)
                    if cause is not None and not any(
                        name.lower() == "x-bb-cause" for name, _ in headers
                    ):
                        headers = [*headers, (HEADER_CAUSE, cause)]
            except Exception:  # never let reporting break the response
                pass
            return start_response(status, headers, *exc_info)

        # Set for as long as the response is being sent, not only while the app is called: the
        # body of a streamed response is made after the call returns. Reset when it is closed.
        token = context.current.set(request)
        try:
            body = self.app(environ, start_and_note)
        except Exception as error:
            client.capture_exception(error)
            _end(client, request, token, default_status=500)
            raise
        file_wrapper = environ.get("wsgi.file_wrapper")
        if isinstance(file_wrapper, type) and isinstance(body, file_wrapper):
            # Wrapped, the server could not send the file the fast way. Timed until here.
            _end(client, request, token)
            return body
        return _Body(body, client, request, token)


class _Body:
    """A WSGI response's body, unchanged, that says when it has been sent."""

    __slots__ = ("_body", "_client", "_ended", "_request", "_token")

    def __init__(
        self,
        body: Iterable[bytes],
        client: client_module.Client,
        request: RequestContext,
        token: Any,
    ) -> None:
        self._body = body
        self._client = client
        self._request = request
        self._token = token
        self._ended = False

    def __iter__(self) -> Iterator[bytes]:
        try:
            yield from self._body
        except Exception as error:
            self._client.capture_exception(error, request=self._request)
            raise

    def close(self) -> None:
        try:
            close = getattr(self._body, "close", None)
            if close is not None:
                close()
        finally:
            if not self._ended:
                self._ended = True
                _end(self._client, self._request, self._token)


def _end(
    client: client_module.Client, request: RequestContext, token: Any, default_status: int = 0
) -> None:
    try:
        context.current.reset(token)
    except ValueError:  # closed in another thread or context than it was started in
        context.current.set(None)
    status = request.status or default_status
    if status:
        client.finish_request(request, status)


def _flask_route(environ: dict[str, Any]) -> str | None:
    """The rule Flask matched, such as "/orders/<int:order_id>", from the request Werkzeug keeps
    in the environ."""
    rule = getattr(environ.get("werkzeug.request"), "url_rule", None)
    path = getattr(rule, "rule", None)
    if not isinstance(path, str):
        return None
    return (environ.get("SCRIPT_NAME") or "") + path


class DjangoMiddleware:
    """For Django, sync or async. First in settings.MIDDLEWARE:

    MIDDLEWARE = ["bugbuster.DjangoMiddleware", ...]
    """

    sync_capable = True
    async_capable = True

    def __init__(self, get_response: Callable[[Any], Any]) -> None:
        from asgiref.sync import iscoroutinefunction, markcoroutinefunction  # Django's own

        self.get_response = get_response
        self._is_async = iscoroutinefunction(get_response)
        if self._is_async:
            markcoroutinefunction(self)

    def __call__(self, request: Any) -> Any:
        if self._is_async:
            return self._acall(request)
        client = client_module._client
        if client is None:
            return self.get_response(request)
        state = _django_start(request)
        token = context.current.set(state)
        response = None
        try:
            response = self.get_response(request)
        except Exception as error:
            client.capture_exception(error)
            raise
        finally:
            context.current.reset(token)
            _django_end(client, state, response)
        return response

    async def _acall(self, request: Any) -> Any:
        client = client_module._client
        if client is None:
            return await self.get_response(request)
        state = _django_start(request)
        token = context.current.set(state)
        response = None
        try:
            response = await self.get_response(request)
        except Exception as error:
            client.capture_exception(error)
            raise
        finally:
            context.current.reset(token)
            _django_end(client, state, response)
        return response


def _django_start(request: Any) -> RequestContext:
    meta = request.META
    return context.start(
        request.method or "GET",
        request.path,
        meta.get("HTTP_TRACEPARENT"),
        meta.get("HTTP_X_REQUEST_ID"),
        _django_route,
        request,
        time.perf_counter_ns(),
    )


def _django_end(client: client_module.Client, state: RequestContext, response: Any) -> None:
    status = getattr(response, "status_code", None) if response is not None else 500
    if not isinstance(status, int):
        return
    state.status = status
    if status >= 500:
        with contextlib.suppress(Exception):  # never let reporting break the response
            cause = client.cause_of(state)
            if cause is not None and not response.has_header(HEADER_CAUSE):
                response[HEADER_CAUSE] = cause
    client.finish_request(state, status)


def _django_route(request: Any) -> str | None:
    """The route Django matched, such as "/orders/<int:order_id>"."""
    route = getattr(getattr(request, "resolver_match", None), "route", None)
    if not isinstance(route, str):
        return None
    if route.startswith("^"):  # a re_path(): its pattern, without the anchors
        route = route[1:].removesuffix("$")
    # The part of the path before the app, if it is not at the root of the site.
    script_name = request.path[: len(request.path) - len(request.path_info)]
    return f"{script_name}/{route}"
