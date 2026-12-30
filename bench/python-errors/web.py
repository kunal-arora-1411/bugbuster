"""A FastAPI app with one SDK in it, set up as a user would. Run by run.py under uvicorn."""

from __future__ import annotations

import os

from fastapi import FastAPI

from workload import handle_request, kind_of

name, collector = os.environ["SDK"], os.environ["COLLECTOR"]

if name.startswith("bugbuster"):
    from sdks import bugbuster_init

    bugbuster_init(collector, os.environ.get("AGENT_SOCKET") if name == "bugbuster-agent" else None)
elif name.startswith("sentry"):
    import sentry_sdk

    from sdks import sentry_options

    sentry_sdk.init(**sentry_options(name, collector))

app = FastAPI()

if name == "otel":
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    provider = TracerProvider(resource=Resource.create({"service.name": "storefront"}))
    exporter = OTLPSpanExporter(endpoint=f"{collector}/v1/traces")
    provider.add_span_processor(BatchSpanProcessor(exporter))
    FastAPIInstrumentor.instrument_app(app, tracer_provider=provider)


@app.get("/ok")
async def ok() -> dict[str, bool]:
    return {"ok": True}


@app.get("/boom/{i}")
async def boom(i: int) -> None:
    handle_request(i, kind_of("steady", i))
