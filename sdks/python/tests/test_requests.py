"""Following requests: the middleware, request logs, and links between services."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from email.message import Message
from types import SimpleNamespace
from typing import Any

import pytest
from conftest import FakeTransport
from test_frameworks import served

import bugbuster
from bugbuster import client as client_module
from bugbuster import context
from bugbuster.routes import RouteTable, latency_bucket

log = logging.getLogger("app.orders")

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
SPAN_ID = "00f067aa0ba902b7"
TRACEPARENT = f"00-{TRACE_ID}-{SPAN_ID}-01"
CAUSE = "fp_0123456789abcdef"


@pytest.fixture(autouse=True)
def _info_is_logged():
    log.setLevel(logging.INFO)
    yield
    log.setLevel(logging.NOTSET)


def get(url: str, headers: dict[str, str] | None = None) -> tuple[int, Message]:
    """The status and headers, which are looked up regardless of case."""
    request = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(request) as response:
            response.read()
            return response.status, response.headers
    except urllib.error.HTTPError as error:
        return error.code, error.headers


def wait_for(sent: FakeTransport, check: Callable[[FakeTransport], bool]) -> None:
    """The server finishes with a request just after it has answered it."""
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        bugbuster.flush()
        if check(sent):
            return
        time.sleep(0.02)
    raise AssertionError("not sent")


def request_lines(sent: FakeTransport) -> list[dict[str, Any]]:
    return [line for line in sent.logs if "logger" not in line["fields"]]


def fastapi_app(middleware: bool = True) -> Any:
    from fastapi import FastAPI, HTTPException
    from fastapi.responses import JSONResponse

    app = FastAPI()
    if middleware:
        app.add_middleware(bugbuster.ASGIMiddleware)

    @app.get("/orders/{order_id}")
    async def order(order_id: int) -> dict[str, int]:
        log.info("looking up order %d", order_id)
        if order_id == 0:
            raise ValueError("no such order")
        return {"order": order_id}

    @app.get("/sync/{order_id}")
    def sync_order(order_id: int) -> dict[str, int]:
        log.info("in a thread")
        if order_id == 0:
            raise ValueError("sync broke")
        return {"order": order_id}

    @app.get("/logged")
    async def logged() -> JSONResponse:
        try:
            raise KeyError("missing")
        except KeyError:
            log.exception("could not find it")
        return JSONResponse({"error": "sorry"}, status_code=500)

    @app.get("/answers-500")
    async def answers_500() -> JSONResponse:
        return JSONResponse({"error": "sorry"}, status_code=503)

    @app.get("/unavailable")
    async def unavailable() -> None:
        raise HTTPException(503, "down for maintenance")

    @app.get("/message-then-error")
    async def message_then_error() -> None:
        bugbuster.capture_message("retrying payment")
        raise ValueError("payment failed")

    @app.get("/message-then-500")
    async def message_then_500() -> JSONResponse:
        bugbuster.capture_message("retrying payment")
        return JSONResponse({"error": "sorry"}, status_code=500)

    return app


@pytest.mark.filterwarnings("ignore::DeprecationWarning")
class TestASGI:
    def test_an_error_carries_the_request(self, start):
        sent = start()
        with served(fastapi_app()) as url:
            status, _ = get(f"{url}/orders/0")
            wait_for(sent, lambda sent: bool(sent.examples))
        assert status == 500  # the app's own answer, unchanged
        [count], [example] = sent.counts, sent.examples
        assert count["count"] == 1  # once, though Uvicorn logs it again
        assert count["endpointCounts"] == {"GET /orders/{order_id}": 1}
        assert example["error"]["message"] == "no such order"
        assert example["source"]["function"] == "order"
        assert re.fullmatch("[0-9a-f]{32}", example["trace"]["traceId"])
        assert re.fullmatch("[0-9a-f]{16}", example["trace"]["spanId"])
        assert "parentSpanId" not in example["trace"]

    def test_log_lines_carry_the_trace_id(self, start):
        sent = start(capture_logs=True)
        with served(fastapi_app()) as url:
            get(f"{url}/orders/0")
            get(f"{url}/orders/1")
            wait_for(sent, lambda sent: len(sent.logs) >= 2 and bool(sent.examples))
        [example] = sent.examples
        lines = [line for line in sent.logs if line["message"].startswith("looking up")]
        assert len(lines) == 2
        assert lines[0]["trace"]["traceId"] == example["trace"]["traceId"]
        assert lines[0]["trace"]["spanId"] == example["trace"]["spanId"]
        assert lines[1]["trace"]["traceId"] != example["trace"]["traceId"]

    def test_in_a_sync_endpoint(self, start):
        """FastAPI runs those in a thread."""
        sent = start(capture_logs=True)
        with served(fastapi_app()) as url:
            get(f"{url}/sync/0")
            wait_for(sent, lambda sent: bool(sent.examples))
        [example] = sent.examples
        [line] = [line for line in sent.logs if line["message"] == "in a thread"]
        assert line["trace"]["traceId"] == example["trace"]["traceId"]
        assert sent.counts[0]["endpointCounts"] == {"GET /sync/{order_id}": 1}

    def test_continues_the_callers_trace(self, start):
        sent = start()
        with served(fastapi_app()) as url:
            get(f"{url}/orders/0", {"traceparent": TRACEPARENT})
            wait_for(sent, lambda sent: bool(sent.examples))
        trace = sent.examples[0]["trace"]
        assert trace["traceId"] == TRACE_ID
        assert trace["parentSpanId"] == SPAN_ID
        assert trace["spanId"] != SPAN_ID

    def test_adopts_a_request_id(self, start):
        sent = start()
        with served(fastapi_app()) as url:
            get(f"{url}/orders/0", {"X-Request-Id": "req-42"})
            wait_for(sent, lambda sent: bool(sent.examples))
        assert sent.examples[0]["trace"]["traceId"] == "req-42"

    def test_outside_a_request(self, start):
        sent = start(capture_logs=True)
        log.info("at startup")
        bugbuster.flush()
        assert "trace" not in sent.logs[0]

    def test_a_5xx_nothing_reported(self, start):
        sent = start()
        with served(fastapi_app()) as url:
            assert get(f"{url}/answers-500")[0] == 503
            wait_for(sent, lambda sent: bool(sent.examples))
        [example] = sent.examples
        assert example["error"]["type"] == "HandledHttpError:GET:/answers-500"
        assert example["error"]["message"] == "HTTP 503: GET /answers-500"
        assert sent.counts[0]["endpointCounts"] == {"GET /answers-500": 1}

    def test_a_5xx_with_a_logged_error_is_that_error(self, start):
        sent = start()
        with served(fastapi_app()) as url:
            assert get(f"{url}/logged")[0] == 500
            wait_for(sent, lambda sent: bool(sent.examples))
            time.sleep(0.1)
            bugbuster.flush()
        assert [example["error"]["type"] for example in sent.examples] == ["KeyError"]

    def test_names_the_error_to_a_traced_caller(self, start):
        sent = start()
        with served(fastapi_app()) as url:
            _, traced = get(f"{url}/logged", {"traceparent": TRACEPARENT})
            _, untraced = get(f"{url}/logged")
            wait_for(sent, lambda sent: bool(sent.counts))
        assert traced["X-BB-Cause"] == sent.counts[0]["fingerprint"]
        assert "X-BB-Cause" not in untraced

    def test_names_a_5xx_nothing_reported(self, start):
        sent = start()
        with served(fastapi_app()) as url:
            _, headers = get(f"{url}/answers-500", {"traceparent": TRACEPARENT})
            wait_for(sent, lambda sent: bool(sent.counts))
        assert headers["X-BB-Cause"] == sent.counts[0]["fingerprint"]

    def test_one_failure_is_one_issue_whoever_calls(self, start):
        """An HTTPException is answered from inside Starlette's `except` block: it is reported,
        traced caller or not, so both requests are the same issue."""
        sent = start()
        with served(fastapi_app()) as url:
            assert get(f"{url}/unavailable")[0] == 503
            _, headers = get(f"{url}/unavailable", {"traceparent": TRACEPARENT})
            wait_for(sent, lambda sent: sum(count["count"] for count in sent.counts) == 2)
        [count] = sent.counts
        assert count["count"] == 2
        assert headers["X-BB-Cause"] == count["fingerprint"]
        assert {example["error"]["type"] for example in sent.examples} == {
            "fastapi.exceptions.HTTPException"
        }

    def test_names_the_error_not_an_earlier_message(self, start):
        sent = start()
        # Wrapped, so the header can be added to the 500 for an error nothing handled.
        with served(bugbuster.ASGIMiddleware(fastapi_app(middleware=False))) as url:
            _, headers = get(f"{url}/message-then-error", {"traceparent": TRACEPARENT})
            wait_for(sent, lambda sent: len(sent.counts) == 2)
        types = {example["error"]["type"]: example for example in sent.examples}
        assert set(types) == {"Message", "ValueError"}
        assert headers["X-BB-Cause"] == types["ValueError"]["fingerprint"]

    def test_a_message_does_not_explain_a_5xx(self, start):
        """A message is not the failure: the 5xx is still reported, and the header names it."""
        sent = start()
        with served(fastapi_app()) as url:
            _, headers = get(f"{url}/message-then-500", {"traceparent": TRACEPARENT})
            wait_for(sent, lambda sent: len(sent.counts) == 2)
        types = {example["error"]["type"]: example for example in sent.examples}
        handled = "HandledHttpError:GET:/message-then-500"
        assert set(types) == {"Message", handled}
        assert headers["X-BB-Cause"] == types[handled]["fingerprint"]

    def test_names_a_sampled_out_error(self, start):
        """With the backend's error sample rate at 0, the header still names the request's own
        error, the issue other occurrences are sent as, not a HandledHttpError never sent."""
        sent = start()
        with served(fastapi_app()) as url:
            client_module._client._sample_rate = 0.0  # as the backend's directive sets it
            _, dropped = get(f"{url}/logged", {"traceparent": TRACEPARENT})
            client_module._client._sample_rate = 1.0
            _, kept = get(f"{url}/logged", {"traceparent": TRACEPARENT})
            wait_for(sent, lambda sent: bool(sent.counts))
            time.sleep(0.1)
            bugbuster.flush()
        assert [example["error"]["type"] for example in sent.examples] == ["KeyError"]
        assert dropped["X-BB-Cause"] == kept["X-BB-Cause"] == sent.counts[0]["fingerprint"]

    def test_an_ignored_path_reports_no_5xx(self, start):
        """A health check that answers 503 on purpose."""
        sent = start(ignore_paths=["/answers-500", "/unavailable"])
        with served(fastapi_app()) as url:
            _, headers = get(f"{url}/answers-500", {"traceparent": TRACEPARENT})
            get(f"{url}/unavailable")
            get(f"{url}/orders/0")
            wait_for(sent, lambda sent: bool(sent.examples))
            time.sleep(0.1)
            bugbuster.flush()
        assert [example["error"]["type"] for example in sent.examples] == ["ValueError"]
        assert "X-BB-Cause" not in headers

    def test_background_tasks_are_not_the_requests_time(self, start):
        """Starlette runs a response's background task after sending it, before the app returns:
        the client waited only for the response."""
        from starlette.applications import Starlette
        from starlette.background import BackgroundTask
        from starlette.responses import JSONResponse
        from starlette.routing import Route

        ran = []

        async def send_email() -> None:
            await asyncio.sleep(0.5)
            ran.append(True)

        async def order(request: Any) -> JSONResponse:
            return JSONResponse({"queued": True}, background=BackgroundTask(send_email))

        app = bugbuster.ASGIMiddleware(Starlette(routes=[Route("/orders", order)]))
        sent = start(log_requests=True)
        with served(app) as url:
            get(f"{url}/orders")
            wait_for(sent, lambda sent: bool(request_lines(sent)))
        assert ran  # the line is handed over once the app returns, after the task
        [line] = request_lines(sent)
        assert line["fields"]["durationMs"] < 400

    def test_no_cause_header_when_turned_off(self, start):
        start(cause_header=False)
        with served(fastapi_app()) as url:
            _, headers = get(f"{url}/logged", {"traceparent": TRACEPARENT})
        assert "X-BB-Cause" not in headers

    def test_a_line_per_request(self, start):
        sent = start(log_requests=True)
        with served(fastapi_app()) as url:
            get(f"{url}/orders/7?token=secret")
            get(f"{url}/nowhere")
            wait_for(sent, lambda sent: len(request_lines(sent)) == 2)
        ok, missing = sorted(request_lines(sent), key=lambda line: line["fields"]["status"])
        assert re.fullmatch(r"GET /orders/7 200 [0-9.]+ms", ok["message"])
        assert ok["level"] == "info"
        assert ok["fields"]["route"] == "/orders/{order_id}"
        assert {**ok["fields"], "durationMs": 0} == {
            "method": "GET",
            "path": "/orders/7",
            "status": 200,
            "durationMs": 0,
            "route": "/orders/{order_id}",
        }
        assert re.fullmatch("[0-9a-f]{32}", ok["trace"]["traceId"])
        assert missing["level"] == "warn"
        assert "route" not in missing["fields"]  # no route matched
        assert sent.counts == []

    def test_request_lines_follow_capture_logs_level(self, start):
        sent = start(log_requests=True, capture_logs="WARNING")
        with served(fastapi_app()) as url:
            get(f"{url}/orders/7")
            get(f"{url}/nowhere")
            get(f"{url}/orders/8")
            wait_for(sent, lambda sent: len(request_lines(sent)) == 1)
            time.sleep(0.1)
            bugbuster.flush()
        assert [line["fields"]["status"] for line in request_lines(sent)] == [404]

    def test_grouped(self, start):
        sent = start(log_requests="group")
        with served(fastapi_app()) as url:
            for order in range(1, 11):
                get(f"{url}/orders/{order}")
            get(f"{url}/orders/0")
            wait_for(sent, lambda sent: bool(sent._items("route")))

        [route] = sent._items("route")
        assert route["method"] == "GET"
        assert route["route"] == "/orders/{order_id}"
        assert route["count"] == 11
        assert route["statusCounts"] == {"200": 10, "500": 1}
        assert sum(route["latency"]["buckets"].values()) == 11
        assert route["latency"]["maxMs"] >= route["latency"]["sumMs"] / 11
        assert route["service"]["name"] == "test-api"

        lines = request_lines(sent)
        kept = sorted(line["fields"]["kept"] for line in lines)
        # The failed one, and of the others the 3 slowest and the first and last, if not those.
        assert kept.count("error") == 1
        assert 3 <= len(lines) - 1 <= 5
        assert set(kept) <= {"error", "slowest", "first", "last"}
        [failed] = [line for line in lines if line["fields"]["kept"] == "error"]
        assert failed["fields"]["status"] == 500
        assert failed["level"] == "error"

    def test_grouped_slow_requests_keep_their_lines(self, start):
        sent = start(log_requests="group", slow_request_ms=0)
        with served(fastapi_app()) as url:
            for order in range(1, 6):
                get(f"{url}/orders/{order}")
            wait_for(sent, lambda sent: bool(sent._items("route")))
        assert [line["fields"]["kept"] for line in request_lines(sent)] == ["slow"] * 5

    def test_grouped_without_messages_sends_only_counts(self, start, capsys):
        sent = start(log_requests="group", include_messages=False)
        assert "not sending request log lines" in capsys.readouterr().err
        with served(fastapi_app()) as url:
            get(f"{url}/orders/1")
            wait_for(sent, lambda sent: bool(sent._items("route")))
        assert sent.logs == []

    def test_ignored_paths(self, start):
        sent = start(log_requests=True, ignore_paths=["/orders/1"])
        with served(fastapi_app()) as url:
            get(f"{url}/orders/1")
            get(f"{url}/orders/2")
            wait_for(sent, lambda sent: bool(request_lines(sent)))
            time.sleep(0.1)
            bugbuster.flush()
        assert [line["fields"]["path"] for line in request_lines(sent)] == ["/orders/2"]

    def test_off_by_default(self, start):
        sent = start(capture_logs=True)
        with served(fastapi_app()) as url:
            get(f"{url}/orders/1")
            time.sleep(0.2)
            bugbuster.flush()
        assert request_lines(sent) == []
        assert sent._items("route") == []

    def test_does_nothing_without_init(self):
        with served(fastapi_app()) as url:
            assert get(f"{url}/orders/1")[0] == 200
            assert get(f"{url}/orders/0")[0] == 500

    def test_a_mounted_app(self, start):
        from fastapi import FastAPI

        sent = start(log_requests=True)
        inner = FastAPI()

        @inner.get("/items/{item}")
        async def item(item: int) -> int:
            return item

        app = FastAPI()
        app.add_middleware(bugbuster.ASGIMiddleware)
        app.mount("/v1", inner)
        with served(app) as url:
            get(f"{url}/v1/items/3")
            wait_for(sent, lambda sent: bool(request_lines(sent)))
        [line] = request_lines(sent)
        assert line["fields"]["route"] == "/v1/items/{item}"
        assert line["fields"]["path"] == "/v1/items/3"

    def test_starlette(self, start):
        from starlette.applications import Starlette
        from starlette.middleware import Middleware
        from starlette.responses import PlainTextResponse
        from starlette.routing import Mount, Route

        async def item(request: Any) -> PlainTextResponse:
            return PlainTextResponse("ok")

        sent = start(log_requests=True)
        routes = [Route("/items/{item:int}", item), Mount("/v2", routes=[Route("/x/{y}", item)])]
        app = Starlette(routes=routes, middleware=[Middleware(bugbuster.ASGIMiddleware)])
        with served(app) as url:
            get(f"{url}/items/3")
            get(f"{url}/v2/x/4")
            wait_for(sent, lambda sent: len(request_lines(sent)) == 2)
        routes_seen = sorted(line["fields"]["route"] for line in request_lines(sent))
        assert routes_seen == ["/items/{item}", "/v2/x/{y}"]


@pytest.mark.filterwarnings("ignore::DeprecationWarning")
class TestAcrossServices:
    def test_trace_headers(self, start):
        from fastapi import FastAPI

        start()
        app = FastAPI()
        app.add_middleware(bugbuster.ASGIMiddleware)

        @app.get("/")
        async def index() -> dict[str, str]:
            return bugbuster.trace_headers()

        with served(app) as url:
            with urllib.request.urlopen(urllib.request.Request(url, headers={})) as response:
                fresh = json.loads(response.read())
            request = urllib.request.Request(url, headers={"traceparent": TRACEPARENT})
            with urllib.request.urlopen(request) as response:
                continued = json.loads(response.read())
        assert re.fullmatch("00-[0-9a-f]{32}-[0-9a-f]{16}-01", fresh["traceparent"])
        assert continued["traceparent"].startswith(f"00-{TRACE_ID}-")
        assert SPAN_ID not in continued["traceparent"]  # this service's span, not the caller's
        assert bugbuster.trace_headers() == {}  # outside a request

    def test_a_request_id_is_passed_on_as_one(self, start):
        start()
        request = context.start("GET", "/", None, "req-42", None, None, 0)
        token = context.current.set(request)
        try:
            assert bugbuster.trace_headers() == {"x-request-id": "req-42"}
        finally:
            context.current.reset(token)

    def test_an_error_caused_by_another_service(self, start):
        """Two services, here in one process: the caller's error is linked to the callee's."""
        from fastapi import FastAPI

        sent = start()
        callee, caller = FastAPI(), FastAPI()
        caller.add_middleware(bugbuster.ASGIMiddleware)

        @callee.get("/stock")
        async def stock() -> None:
            raise LookupError("the stock database is down")

        # Wrapped rather than added: Starlette answers an error nothing handled from outside the
        # app's middleware, where a header cannot be added.
        with served(bugbuster.ASGIMiddleware(callee)) as callee_url:

            @caller.get("/checkout")
            def checkout() -> None:
                request = urllib.request.Request(
                    f"{callee_url}/stock", headers=bugbuster.trace_headers()
                )
                try:
                    urllib.request.urlopen(request)
                except urllib.error.HTTPError as error:
                    bugbuster.note_downstream_response(error)
                raise RuntimeError("could not check out")

            with served(caller) as caller_url:
                assert get(f"{caller_url}/checkout")[0] == 500
                wait_for(sent, lambda sent: len(sent.examples) == 2)

        examples = {example["error"]["type"]: example for example in sent.examples}
        counts = {count["fingerprint"]: count for count in sent.counts}
        cause, effect = examples["LookupError"], examples["RuntimeError"]
        assert effect["causedBy"] == cause["fingerprint"]
        assert counts[effect["fingerprint"]]["causedBy"] == {cause["fingerprint"]: 1}
        assert "causedBy" not in counts[cause["fingerprint"]]
        assert effect["trace"]["traceId"] == cause["trace"]["traceId"]
        assert cause["trace"]["parentSpanId"] == effect["trace"]["spanId"]

    @pytest.mark.parametrize(
        "response",
        [
            pytest.param(SimpleNamespace(status_code=200, headers={"X-BB-Cause": CAUSE}), id="2xx"),
            pytest.param(SimpleNamespace(status_code=502, headers={}), id="no-header"),
            pytest.param(SimpleNamespace(status=503, headers={"X-BB-Cause": "nonsense"}), id="bad"),
            pytest.param(object(), id="not-a-response"),
            pytest.param(None, id="none"),
        ],
    )
    def test_responses_that_name_no_cause(self, response):
        request = context.start("GET", "/", None, None, None, None, 0)
        token = context.current.set(request)
        try:
            bugbuster.note_downstream_response(response)
        finally:
            context.current.reset(token)
        assert request.downstream_cause is None

    @pytest.mark.parametrize(
        "headers",
        [{"x-bb-cause": CAUSE}, {"X-BB-Cause": [CAUSE]}, {"X-BB-Cause": CAUSE.encode()}],
    )
    def test_responses_that_do(self, headers):
        request = context.start("GET", "/", None, None, None, None, 0)
        token = context.current.set(request)
        try:
            bugbuster.note_downstream_response(SimpleNamespace(status=503, headers=headers))
        finally:
            context.current.reset(token)
        assert request.downstream_cause == CAUSE


def flask_app() -> Any:
    from flask import Flask, Response

    app = Flask("shop")
    app.wsgi_app = bugbuster.WSGIMiddleware(app.wsgi_app)  # type: ignore[method-assign]

    @app.get("/orders/<int:order_id>")
    def order(order_id: int) -> dict[str, int]:
        log.info("looking up order %d", order_id)
        if order_id == 0:
            raise ValueError("flask broke")
        return {"order": order_id}

    @app.get("/stream")
    def stream() -> Response:
        def body() -> Any:
            yield "one"
            try:
                raise ValueError("stream broke")
            except ValueError:
                log.exception("streaming failed")
            yield "sorry"

        return Response(body())

    return app


class TestWSGI:
    def test_an_error_carries_the_request(self, start):
        sent = start(capture_logs=True)
        client = flask_app().test_client()
        assert client.get("/orders/0", headers={"traceparent": TRACEPARENT}).status_code == 500
        bugbuster.flush()
        [count], [example] = sent.counts, sent.examples
        assert count["endpointCounts"] == {"GET /orders/<int:order_id>": 1}
        assert example["trace"]["traceId"] == TRACE_ID
        assert example["trace"]["parentSpanId"] == SPAN_ID
        [line] = [line for line in sent.logs if line["message"] == "looking up order 0"]
        assert line["trace"]["traceId"] == TRACE_ID

    def test_names_the_error_to_a_traced_caller(self, start):
        sent = start()
        client = flask_app().test_client()
        response = client.get("/orders/0", headers={"traceparent": TRACEPARENT})
        bugbuster.flush()
        assert response.headers["X-BB-Cause"] == sent.counts[0]["fingerprint"]
        assert "X-BB-Cause" not in client.get("/orders/0").headers

    def test_a_line_per_request(self, start):
        sent = start(log_requests=True)
        client = flask_app().test_client()
        # Flask's test client does not close a response, as a server does, until it is told to.
        client.get("/orders/5?email=someone@example.com").close()
        client.get("/nowhere").close()
        bugbuster.flush()
        ok, missing = request_lines(sent)
        assert ok["fields"]["route"] == "/orders/<int:order_id>"
        assert ok["fields"]["path"] == "/orders/5"
        assert ok["fields"]["status"] == 200
        assert missing["fields"]["status"] == 404
        assert "route" not in missing["fields"]

    def test_an_error_while_streaming(self, start):
        sent = start(log_requests=True)
        with flask_app().test_client().get("/stream") as response:
            assert response.data == b"onesorry"
        bugbuster.flush()
        [example] = sent.examples
        [line] = request_lines(sent)
        assert example["trace"]["traceId"] == line["trace"]["traceId"]
        assert example["error"]["message"] == "stream broke"

    def test_an_error_that_escapes(self, start):
        sent = start(log_requests=True)
        app = flask_app()
        app.config["PROPAGATE_EXCEPTIONS"] = True
        with pytest.raises(ValueError, match="flask broke"):
            app.test_client().get("/orders/0")
        bugbuster.flush()
        [example] = sent.examples
        [line] = request_lines(sent)
        assert line["fields"]["status"] == 500
        assert example["trace"]["traceId"] == line["trace"]["traceId"]

    def test_one_failure_is_one_issue_whoever_calls(self, start):
        """A WSGI app that answers a 503 from inside its `except` block."""
        from wsgiref.util import setup_testing_defaults

        def app(environ: dict[str, Any], start_response: Any) -> list[bytes]:
            try:
                raise ConnectionError("database is down")
            except ConnectionError:
                start_response("503 Service Unavailable", [("Content-Type", "text/plain")])
            return [b"sorry"]

        sent = start()
        answers = []
        for headers in ({}, {"HTTP_TRACEPARENT": TRACEPARENT}):
            environ: dict[str, Any] = {"PATH_INFO": "/down", **headers}
            setup_testing_defaults(environ)
            body = bugbuster.WSGIMiddleware(app)(
                environ, lambda status, headers, *_: answers.append(dict(headers))
            )
            list(body)
            body.close()  # type: ignore[attr-defined]
        bugbuster.flush()
        [count] = sent.counts
        assert count["count"] == 2
        assert sent.examples[0]["error"]["type"] == "ConnectionError"
        assert "X-BB-Cause" not in answers[0]
        assert answers[1]["X-BB-Cause"] == count["fingerprint"]

    def test_a_plain_wsgi_app(self, start):
        from wsgiref.util import setup_testing_defaults

        def app(environ: dict[str, Any], start_response: Any) -> list[bytes]:
            log.error("logged here", exc_info=ValueError("plain"))
            start_response("200 OK", [("Content-Type", "text/plain")])
            return [b"ok"]

        sent = start(log_requests=True)
        environ: dict[str, Any] = {"PATH_INFO": "/plain", "QUERY_STRING": "a=1"}
        setup_testing_defaults(environ)
        body = bugbuster.WSGIMiddleware(app)(environ, lambda *args: None)
        assert list(body) == [b"ok"]
        body.close()  # type: ignore[attr-defined]
        bugbuster.flush()
        [line] = request_lines(sent)
        assert line["message"].startswith("GET /plain 200 ")
        assert sent.examples[0]["trace"]["traceId"] == line["trace"]["traceId"]


@pytest.fixture
def django_app():
    import django
    from django.conf import settings
    from django.http import HttpResponse
    from django.test import override_settings
    from django.urls import path

    if not settings.configured:
        settings.configure(ALLOWED_HOSTS=["*"], SECRET_KEY="test")
        django.setup()

    def order(request: Any, order_id: int) -> HttpResponse:
        log.info("looking up order %d", order_id)
        if order_id == 0:
            raise ValueError("django broke")
        return HttpResponse("ok")

    async def async_order(request: Any, order_id: int) -> HttpResponse:
        log.info("looking up order %d", order_id)
        if order_id == 0:
            raise ValueError("async django broke")
        return HttpResponse("ok")

    def answers_500(request: Any) -> HttpResponse:
        return HttpResponse("sorry", status=500)

    urls = type(
        "urls",
        (),
        {
            "urlpatterns": [
                path("orders/<int:order_id>", order),
                path("async/<int:order_id>", async_order),
                path("answers-500", answers_500),
            ]
        },
    )
    with override_settings(ROOT_URLCONF=urls, MIDDLEWARE=["bugbuster.DjangoMiddleware"]):
        yield


class TestDjango:
    def test_an_error_carries_the_request(self, start, django_app):
        from django.test import Client

        sent = start(capture_logs=True, log_requests=True)
        client = Client(raise_request_exception=False, HTTP_TRACEPARENT=TRACEPARENT)
        response = client.get("/orders/0")
        assert response.status_code == 500
        bugbuster.flush()
        [count], [example] = sent.counts, sent.examples
        assert count["endpointCounts"] == {"GET /orders/<int:order_id>": 1}
        assert example["error"]["message"] == "django broke"
        assert example["trace"]["traceId"] == TRACE_ID
        assert response.headers["X-BB-Cause"] == count["fingerprint"]
        [line] = request_lines(sent)
        assert line["fields"]["route"] == "/orders/<int:order_id>"
        assert line["fields"]["status"] == 500
        assert line["trace"]["traceId"] == TRACE_ID

    def test_async(self, start, django_app):
        from django.test import AsyncClient

        sent = start(capture_logs=True, log_requests=True)
        response = asyncio.run(AsyncClient(raise_request_exception=False).get("/async/0"))
        assert response.status_code == 500
        bugbuster.flush()
        [example] = sent.examples
        assert example["error"]["message"] == "async django broke"
        [line] = [line for line in sent.logs if line["message"] == "looking up order 0"]
        assert line["trace"]["traceId"] == example["trace"]["traceId"]
        [request_line] = request_lines(sent)
        assert request_line["fields"]["route"] == "/async/<int:order_id>"

    def test_a_5xx_nothing_reported(self, start, django_app):
        from django.test import Client

        sent = start()
        assert Client().get("/answers-500").status_code == 500
        bugbuster.flush()
        [example] = sent.examples
        assert example["error"]["type"] == "HandledHttpError:GET:/answers-500"


class TestRouteTable:
    def test_latency_buckets_match_the_node_sdk(self):
        # Math.ceil(Math.log2(ms) * 4), at least -27, from packages/types/src/route.ts.
        assert [latency_bucket(ms) for ms in (0, -1, 0.001, 1, 1.5, 2, 12.5, 1000)] == [
            -27,
            -27,
            -27,
            0,
            3,
            4,
            15,
            40,
        ]

    def test_too_many_routes_are_counted_together(self):
        table = RouteTable(max_routes=2)
        for number in range(5):
            table.record(finished(f"/r{number}", 200, 1.0), logged=False)
        deltas, _ = table.drain(time.time())
        assert [(delta.method, delta.route, delta.count) for delta in deltas] == [
            ("GET", "/r0", 1),
            ("GET", "/r1", 1),
            ("*", "<other>", 3),
        ]

    def test_examples_are_each_kept_once(self):
        table = RouteTable()
        requests = [finished("/r", 200, ms) for ms in (1.0, 5.0, 9.0, 3.0, 2.0)]
        for request in requests:
            table.record(request, logged=False)
        table.record(finished("/r", 500, 100.0), logged=True)
        [delta], examples = table.drain(time.time())
        assert delta.count == 6
        assert delta.max_ms == 100.0
        kept = [(request.duration_ms, why) for request, why in examples]
        assert kept == [
            (9.0, "slowest"),
            (5.0, "slowest"),
            (3.0, "slowest"),
            (1.0, "first"),
            (2.0, "last"),
        ]
        assert table.drain(time.time()) == ([], [])


def finished(route: str, status: int, duration_ms: float) -> context.RequestContext:
    request = context.start("GET", route, None, None, None, None, 0)
    request.route, request.status, request.duration_ms = route, status, duration_ms
    request.timestamp = time.time()
    return request


class TestOptions:
    @pytest.mark.parametrize(
        ("options", "says"),
        [
            ({"log_requests": "grouped"}, "log_requests must be"),
            ({"slow_request_ms": -1}, "slow_request_ms must be"),
        ],
    )
    def test_says_so_when_one_is_wrong(self, capsys, options, says):
        settings = {"project": "p", "api_key": "key", "backend_url": "https://x.example"}
        assert bugbuster.init(**settings, **options) is False
        assert says in capsys.readouterr().err

    def test_requests_past_the_cap_are_dropped_and_counted(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "MAX_WAITING_REQUESTS", 2)
        sent = start(log_requests=True)
        client = client_module._client
        assert client is not None
        client._ensure_thread = lambda: None  # type: ignore[method-assign]
        for number in range(3):
            request = context.start("GET", f"/r{number}", None, None, None, None, 0)
            client.finish_request(request, 200)
        bugbuster.flush()
        assert [line["fields"]["path"] for line in request_lines(sent)] == ["/r0", "/r1"]
        assert sent.drops[0]["droppedBufferFull"] == 1


class TestIds:
    def test_a_traceparent_that_is_not_valid_is_ignored(self):
        for header in ("garbage", f"ff-{TRACE_ID}-{SPAN_ID}-01", f"00-{'0' * 32}-{SPAN_ID}-01"):
            request = context.start("GET", "/", header, None, None, None, 0)
            assert request.trace_id != TRACE_ID
            assert request.parent_span_id is None

    def test_a_request_id_that_is_not_an_id_is_ignored(self):
        request = context.start("GET", "/", None, "not an id <script>", None, None, 0)
        assert re.fullmatch("[0-9a-f]{32}", request.trace_id)

    @pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork on Windows")
    @pytest.mark.filterwarnings("ignore:This process .* is multi-threaded")
    def test_forked_workers_make_different_ids(self):
        reader, writer = os.pipe()
        pid = os.fork()
        if pid == 0:  # the child
            os.write(writer, context.new_ids()[0].encode())
            os._exit(0)
        os.waitpid(pid, 0)
        assert os.read(reader, 64).decode() != context.new_ids()[0]
