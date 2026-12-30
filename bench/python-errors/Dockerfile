# Built from the root of the repo, for the Agent:
#   docker build -t bb-pybench -f bench/python-errors/Dockerfile .

# The Agent, from this repo: the one on npm predates Agent protocol 2.
FROM node:22-bookworm-slim AS agent
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/types packages/types
COPY packages/agent packages/agent
RUN pnpm install --frozen-lockfile --filter "@bugbusterhq/agent..." --reporter=silent \
 && pnpm --filter @bugbusterhq/types build && pnpm --filter @bugbusterhq/agent build

FROM python:3.12-slim
WORKDIR /bench
ENV PYTHONDONTWRITEBYTECODE=1 PIP_ROOT_USER_ACTION=ignore PIP_DISABLE_PIP_VERSION_CHECK=1
# wrk makes the web requests; Node needs libstdc++
RUN apt-get update -qq && apt-get install -qq -y --no-install-recommends wrk libstdc++6 > /dev/null
COPY --from=agent /usr/local/bin/node /usr/local/bin/node
COPY --from=agent /repo /repo
COPY bench/python-errors/requirements.txt .
RUN pip install -q --no-cache-dir -r requirements.txt
COPY bench/python-errors/*.py bench/python-errors/agent.mjs ./
CMD ["python", "run.py"]
