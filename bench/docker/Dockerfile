# syntax=docker/dockerfile:1
# One image, two builds of BugBuster for Node: the code before the latency work (/opt/v/start, from
# the "start" build context that run.sh fills with `git archive`) and the current working tree
# (/opt/v/now). The benchmark's own scripts always come from /opt/v/now. Python (a virtualenv in
# /opt/py with this checkout's SDK) and the Go service (/opt/go) are built from the working tree
# only. See README.md.

# The Go service, built against this checkout's Go SDK (bench/overhead/go's go.mod replaces it).
FROM golang:1.26-bookworm AS go-service
WORKDIR /src
COPY sdks/go sdks/go
COPY bench/overhead/go bench/overhead/go
RUN cd bench/overhead/go && CGO_ENABLED=0 go build -trimpath -o /out/overhead-service .

FROM node:22.23.4-bookworm-slim

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    MONGOMS_DISABLE_POSTINSTALL=1 \
    CI=true
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate

# Python (Debian's, 3.11) and OpenTelemetry for the Python service; the SDK comes further down.
RUN apt-get update -qq \
    && apt-get install -qq -y --no-install-recommends python3 python3-venv > /dev/null \
    && rm -rf /var/lib/apt/lists/*
COPY bench/overhead/python/requirements.txt /tmp/py-requirements.txt
RUN python3 -m venv /opt/py \
    && /opt/py/bin/pip install -q --no-cache-dir --disable-pip-version-check -r /tmp/py-requirements.txt

COPY --from=go-service /out/overhead-service /opt/go/overhead-service

# The starting point. Its lockfile predates the fix in 417f9f4, so it cannot install frozen.
COPY --from=start / /opt/v/start
RUN cd /opt/v/start && pnpm install --no-frozen-lockfile && pnpm build

COPY . /opt/v/now
RUN cd /opt/v/now && pnpm install --frozen-lockfile && pnpm build
# Installed like an app installs it, so it sits in site-packages and counts as a library.
RUN /opt/py/bin/pip install -q --no-cache-dir --disable-pip-version-check /opt/v/now/sdks/python

WORKDIR /opt/v/now/bench/overhead
