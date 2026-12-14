FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    COWORKER_STATE_DIR=/state \
    COWORKER_DEDICATED_BOT_RUNTIME=1 \
    HOME=/state/home

WORKDIR /opt/openworker
# Playwright's bundled Node needs libatomic on arm64 before it can install Chromium.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml README.md ./
COPY coworker ./coworker
RUN pip install --no-cache-dir '.[browser,messaging]'
RUN python -m playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home bot \
    && mkdir -p /state/home \
    && chown -R bot:bot /state \
    && chmod -R a+rX /opt/playwright
COPY deploy/bots/entrypoint.sh /usr/local/bin/bot-entrypoint
RUN chmod 755 /usr/local/bin/bot-entrypoint
USER bot
ENTRYPOINT ["bot-entrypoint"]
