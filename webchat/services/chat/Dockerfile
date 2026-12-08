FROM python:3.12-slim AS base
WORKDIR /srv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libmagic1 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
RUN useradd --create-home chat && install -d -o chat -g chat /home/chat/.cache/huggingface
CMD ["uvicorn", "app.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--ws-max-size", "32768"]

FROM base AS tests
RUN apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/*
COPY tests/requirements.txt test-requirements.txt
RUN pip install --no-cache-dir -r test-requirements.txt
COPY alembic.ini .
COPY migrations ./migrations
COPY app ./app
COPY tests ./tests
USER chat
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests"]

FROM base AS social-fixture
COPY tests/__init__.py tests/social.py ./tests/
USER chat

FROM base AS runtime
COPY alembic.ini .
COPY migrations ./migrations
COPY app ./app
USER chat
