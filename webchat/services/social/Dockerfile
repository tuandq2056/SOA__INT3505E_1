FROM python:3.12-slim AS base
WORKDIR /srv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
RUN useradd --create-home social
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]

FROM base AS tests
COPY tests/requirements.txt test-requirements.txt
RUN pip install --no-cache-dir -r test-requirements.txt
COPY app ./app
COPY tests ./tests
USER social
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "-rxX", "tests"]

FROM base AS identity-fixture
COPY tests/__init__.py tests/identity.py ./tests/
USER social

FROM base AS runtime
COPY app ./app
USER social
