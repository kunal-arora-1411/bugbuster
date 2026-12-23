"""The promise of this SDK: one `bugbuster.init()` covers any framework, with no adapter.

Each test makes a real app fail, with nothing BugBuster-specific in the app.
"""

from __future__ import annotations

import logging
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest


@contextmanager
def served(app: Any) -> Iterator[str]:
    """Runs an ASGI app under Uvicorn, with Uvicorn's own logging settings."""
    import uvicorn

    server = uvicorn.Server(uvicorn.Config(app, port=0, log_level="info"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "Uvicorn did not start"
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{server.servers[0].sockets[0].getsockname()[1]}"
    finally:
        server.should_exit = True
        thread.join(10)


def get(url: str) -> int:
    try:
        with urllib.request.urlopen(url) as response:
            response.read()
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


@pytest.mark.filterwarnings("ignore::DeprecationWarning")
class TestFastAPI:
    def test_an_unhandled_error(self, start):
        from fastapi import FastAPI

        sent = start()
        app = FastAPI()

        @app.get("/")
        async def index() -> None:
            raise ValueError("fastapi broke")

        with served(app) as url:
            assert get(url) == 500
            example = sent.wait_for_example()
        assert example["error"]["message"] == "fastapi broke"
        assert example["source"]["function"] == "index"

    def test_an_error_handled_in_the_middle_of_a_stream(self, start):
        """The response is a 200, so nothing that looks only at statuses could see this."""
        from fastapi import FastAPI
        from fastapi.responses import StreamingResponse

        sent = start()
        app = FastAPI()

        async def stream() -> Any:
            yield "data: hello\n\n"
            try:
                raise ValueError("stream broke")
            except Exception:
                logging.getLogger("app.chat").exception("Streaming chat request failed")
                yield "data: sorry\n\n"

        @app.get("/")
        async def index() -> StreamingResponse:
            return StreamingResponse(stream())

        with served(app) as url:
            assert get(url) == 200
            example = sent.wait_for_example()
        assert example["error"]["message"] == "stream broke"


def test_flask(start):
    from flask import Flask

    sent = start()
    app = Flask("shop")

    @app.get("/")
    def index() -> None:
        raise ValueError("flask broke")

    assert app.test_client().get("/").status_code == 500
    example = sent.wait_for_example()
    assert example["error"]["message"] == "flask broke"
    assert example["source"]["function"] == "index"


@pytest.fixture(scope="module")
def django_urls() -> Iterator[None]:
    import django
    from django.conf import settings
    from django.test import override_settings
    from django.urls import path

    def index(request: Any) -> None:
        raise ValueError("django broke")

    async def async_index(request: Any) -> None:
        raise ValueError("async django broke")

    if not settings.configured:  # once per process, whichever test is first
        settings.configure(ALLOWED_HOSTS=["*"], SECRET_KEY="test")
        django.setup()
    urls = type("urls", (), {"urlpatterns": [path("", index), path("async", async_index)]})
    with override_settings(ROOT_URLCONF=urls):
        yield


def test_django(start, django_urls):
    from django.test import Client

    sent = start()
    assert Client(raise_request_exception=False).get("/").status_code == 500
    example = sent.wait_for_example()
    assert example["error"]["message"] == "django broke"
    assert example["source"]["function"] == "index"


def test_django_async(start, django_urls):
    import asyncio

    from django.test import AsyncClient

    sent = start()
    response = asyncio.run(AsyncClient(raise_request_exception=False).get("/async"))
    assert response.status_code == 500
    assert sent.wait_for_example()["error"]["message"] == "async django broke"


def test_celery(start):
    from celery import Celery

    sent = start()
    app = Celery("jobs")
    app.conf.task_always_eager = True

    @app.task
    def job() -> None:
        raise ValueError("celery broke")

    job.delay()
    example = sent.wait_for_example()
    assert example["error"]["message"] == "celery broke"
    assert example["source"]["function"] == "job"
