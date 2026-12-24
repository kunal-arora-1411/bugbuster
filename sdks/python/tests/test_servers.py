"""Real servers: Uvicorn, Gunicorn and Celery."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from agent import running_agent
from receiver import running_receiver

pytestmark = pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork on Windows")


@contextmanager
def running(command: list[str], directory: Path, url: str) -> Iterator[None]:
    process = subprocess.Popen(
        command,
        cwd=directory,
        env={**os.environ, "BUGBUSTER_API_KEY": "k", "BUGBUSTER_BACKEND_URL": url},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        yield
    finally:
        process.terminate()
        process.wait(20)


APP = """
import os
import bugbuster
from fastapi import FastAPI

bugbuster.init(project="served", agent_socket_path="/none")
app = FastAPI()

@app.get("/")
def index():
    raise ValueError(f"worker {os.getpid()}")
"""


FLASK_APP = """
import bugbuster
from flask import Flask

bugbuster.init(project="served", agent_socket_path="/none")
app = Flask(__name__)

@app.get("/")
def index():
    raise ValueError("flask broke")
"""

GUNICORN = ["gunicorn", "served:app", "--workers", "2", "--bind", "127.0.0.1:{port}"]
GUNICORN_UVICORN = [*GUNICORN, "--worker-class", "uvicorn.workers.UvicornWorker"]
UVICORN = ["uvicorn", "served:app", "--port", "{port}"]


def served(command: list[str], port: int) -> list[str]:
    return [sys.executable, "-m", *(part.format(port=port) for part in command)]


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def break_the_app(port: int) -> None:
    """Asks for a page that fails, once the server is up."""
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/")
        except urllib.error.HTTPError as error:
            assert error.code == 500
            return
        except OSError:
            time.sleep(0.1)
    raise AssertionError("the server did not start")


@pytest.mark.parametrize("preload", [[], ["--preload"]], ids=["normal", "preload"])
def test_gunicorn_workers(tmp_path: Path, preload: list[str]):
    (tmp_path / "served.py").write_text(APP)
    port = free_port()
    command = served([*GUNICORN_UVICORN, *preload], port)
    with running_receiver() as receiver, running(command, tmp_path, receiver.url):
        break_the_app(port)
        [example, *_] = receiver.wait_for_errors(1)
    assert example["error"]["message"].startswith("worker ")
    assert example["source"]["function"] == "index"


@pytest.mark.parametrize(
    ("app", "command"),
    [
        pytest.param(APP, UVICORN, id="uvicorn"),
        pytest.param(APP, [*UVICORN, "--workers", "2"], id="uvicorn-workers"),
        pytest.param(APP, GUNICORN_UVICORN, id="gunicorn-uvicorn"),
        pytest.param(APP, [*GUNICORN_UVICORN, "--preload"], id="gunicorn-uvicorn-preload"),
        pytest.param(FLASK_APP, GUNICORN, id="gunicorn"),
    ],
)
def test_an_error_just_before_the_server_stops(tmp_path: Path, app: str, command: list[str]):
    (tmp_path / "served.py").write_text(app)
    port = free_port()
    with running_receiver() as receiver:
        with running(served(command, port), tmp_path, receiver.url):
            break_the_app(port)
        [example] = receiver.payloads("exemplar")
    assert example["source"]["function"] == "index"


@pytest.mark.parametrize(
    "command",
    [pytest.param(UVICORN, id="uvicorn"), pytest.param(GUNICORN_UVICORN, id="gunicorn-uvicorn")],
)
def test_behind_the_agent(tmp_path: Path, command: list[str]):
    """The stop hook sends the last error over the connection the SDK keeps to the Agent."""
    with running_agent(tmp_path) as agent:
        app = APP.replace('agent_socket_path="/none"', f"agent_socket_path={agent.path!r}")
        (tmp_path / "served.py").write_text(app)
        port = free_port()
        with running(served(command, port), tmp_path, "http://127.0.0.1:9/unused"):
            break_the_app(port)
        [example] = agent.items("exemplar")
    assert example["source"]["function"] == "index"


REQUESTS_APP = """
import bugbuster
from fastapi import FastAPI

bugbuster.init(project="served", agent_socket_path="/none", log_requests="group")
app = FastAPI()
app.add_middleware(bugbuster.ASGIMiddleware)

@app.get("/orders/{order_id}")
def order(order_id: int):
    if order_id == 0:
        raise ValueError("no such order")
    return {"order": order_id}
"""

FLASK_REQUESTS_APP = """
import bugbuster
from flask import Flask

bugbuster.init(project="served", agent_socket_path="/none", log_requests="group")
app = Flask(__name__)
app.wsgi_app = bugbuster.WSGIMiddleware(app.wsgi_app)

@app.get("/orders/<int:order_id>")
def order(order_id):
    if order_id == 0:
        raise ValueError("no such order")
    return {"order": order_id}
"""


def ask(port: int, path: str) -> int:
    """The status of a page, once the server is up."""
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}") as response:
                return int(response.status)
        except urllib.error.HTTPError as error:
            return error.code
        except OSError:
            time.sleep(0.1)
    raise AssertionError("the server did not start")


@pytest.mark.parametrize(
    ("app", "command", "route"),
    [
        pytest.param(REQUESTS_APP, UVICORN, "/orders/{order_id}", id="uvicorn"),
        pytest.param(REQUESTS_APP, GUNICORN_UVICORN, "/orders/{order_id}", id="gunicorn-uvicorn"),
        pytest.param(FLASK_REQUESTS_APP, GUNICORN, "/orders/<int:order_id>", id="gunicorn"),
    ],
)
def test_grouped_request_logs(tmp_path: Path, app: str, command: list[str], route: str):
    (tmp_path / "served.py").write_text(app)
    port = free_port()
    with running_receiver() as receiver:
        with running(served(command, port), tmp_path, receiver.url):
            assert [ask(port, f"/orders/{number}") for number in (1, 2, 3, 0)] == [200] * 3 + [500]
        routes = receiver.payloads("route")
        [example] = receiver.payloads("exemplar")
        [count] = receiver.payloads("fold")
        lines = receiver.payloads("log")

    # The two workers may have shared the requests between them.
    assert {(item["method"], item["route"]) for item in routes} == {("GET", route)}
    assert sum(item["count"] for item in routes) == 4
    assert example["error"]["message"] == "no such order"
    assert count["endpointCounts"] == {f"GET {route}": 1}
    [failed] = [line for line in lines if line["fields"].get("kept") == "error"]
    assert failed["fields"]["status"] == 500
    assert failed["trace"]["traceId"] == example["trace"]["traceId"]


JOBS = """
import bugbuster
from celery import Celery

bugbuster.init(project="jobs", agent_socket_path="/none")
app = Celery("jobs", broker="filesystem://")
app.conf.broker_transport_options = {"data_folder_in": "queue", "data_folder_out": "queue"}
app.conf.worker_max_tasks_per_child = 1  # the worker process ends as soon as the job fails

@app.task
def job():
    raise ValueError("celery broke")
"""


def test_celery_workers(tmp_path: Path):
    (tmp_path / "jobs.py").write_text(JOBS)
    (tmp_path / "queue").mkdir()
    send = [sys.executable, "-c", "import jobs; jobs.job.delay()"]
    subprocess.run(send, cwd=tmp_path, check=True, timeout=60)

    command = [sys.executable, "-m", "celery", "-A", "jobs", "worker", "--pool", "prefork"]
    command += ["--concurrency", "1", "--without-gossip", "--without-mingle"]
    with running_receiver() as receiver, running(command, tmp_path, receiver.url):
        [example, *_] = receiver.wait_for_errors(1)
    assert example["error"]["message"] == "celery broke"
    assert example["source"]["function"] == "job"
