SHELL := /bin/bash
.DEFAULT_GOAL := help

COMPOSE_FILE ?= webchat/docker-compose.yml
COMPOSE_PROJECT ?= webchat
GATEWAY_PORT ?= 8080
WEB_PORT ?= 5173
VITE_PORT ?= 5174
MINIO_ACCESS_KEY ?= webchat_minio
MINIO_SECRET_KEY ?= webchat_minio_secret

DC = GATEWAY_PORT=$(GATEWAY_PORT) WEB_PORT=$(WEB_PORT) MINIO_ACCESS_KEY=$(MINIO_ACCESS_KEY) MINIO_SECRET_KEY=$(MINIO_SECRET_KEY) docker compose -p $(COMPOSE_PROJECT) -f $(COMPOSE_FILE)

.PHONY: help all up up-all up-db up-identity up-social up-chat up-gateway up-web up-web-dev \
        identity social chat gateway web db \
        down clean ps logs seed test test-e2e test-ui test-schema test-load test-benchmark \
        test-identity-unit test-identity-fuzz test-identity-security test-identity-k6 test-identity-chaos test-identity-perf test-identity-hardcore \
        gen-newman test-newman-generated test-locust test-locust-headless \
        unit-test integration-test e2e-test locust

help:
	@echo "WebChat SOA - Makefile"
	@echo ""
	@echo "Khoi chay tat ca / tung service:"
	@echo "  make up-all       (hoac 'make up' / 'make up all') Khoi chay toan bo backend + gateway + web"
	@echo "  make up-db        Khoi chay Postgres DBs + MinIO"
	@echo "  make up-identity  Khoi chay Identity (+ identity-db)"
	@echo "  make up-social    Khoi chay Social (+ social-db + identity)"
	@echo "  make up-chat      Khoi chay Chat (+ chat-db + minio + social)"
	@echo "  make up-gateway   Khoi chay Nginx Gateway (+ tat ca backend)"
	@echo "  make up-web       Khoi chay Frontend container (http://127.0.0.1:$(WEB_PORT))"
	@echo "  make up-web-dev   Khoi chay Frontend Vite dev HMR (port $(VITE_PORT) -> GATEWAY_PORT=$(GATEWAY_PORT))"
	@echo ""
	@echo "Quan ly & Kiem thu:"
	@echo "  make ps               Xem trang thai cac container"
	@echo "  make logs [S=svc]     Xem log (vd: make logs S=identity)"
	@echo "  make seed             Seed du lieu mau (long/lam/nghia/tuan + test1..test10)"
	@echo "  make unit-test        Chay Unit tests + Coverage cho Identity va in bao cao"
	@echo "  make integration-test Chay Schema + OWASP Probe + Chaos Redis cho Identity va in bao cao"
	@echo "  make e2e-test         Chay Portman + Schemathesis-Newman + WS + Playwright E2E va in bao cao"
	@echo ""
	@echo "Kiem thu tach theo tinh nang (nhanh khi tich hop moi - webchat/apitest/features.mk):"
	@echo "  [Integration]"
	@echo "  make int-schema       Kiem tra Gateway OpenAPI JSON schema & X-Request-ID"
	@echo "  make int-security     Chay OWASP Gateway /internal, JWT gia, Brute-force 429, Headers"
	@echo "  make int-oauth-tts    Chay Google OAuth PKCE/cookie/state + Azure Speech TTS live"
	@echo "  make int-social-chat  Chay Tich hop cheo Identity <-> Social <-> Chat (Media/WS/AI/IDOR)"
	@echo "  make int-chaos        Chay Chaos ngat Redis Outbox + Social/MinIO fail-closed 503"
	@echo "  [E2E]"
	@echo "  make e2e-smoke        Chay nhanh luong cot loi (Schema + Identity + WS Chat)"
	@echo "  make e2e-auth         Chay Auth, Password policy, Refresh rotation/reuse, Revoke"
	@echo "  make e2e-oauth-tts    Chay Google OAuth + Azure TTS probe + Playwright Google UI"
	@echo "  make e2e-social       Chay Ket ban, Nhom idempotent, Cursor, Phan quyen Social"
	@echo "  make e2e-chat         Chay Chat REST + WS 15 tin/replay/backfill + Media/WAV + AI Summary"
	@echo "  make e2e-contract     Chay Portman Chained + Portman Variation + Schemathesis Fuzz"
	@echo "  make e2e-ui           Chay Playwright UI (ho tro SPEC=... GREP=\"...\")"
	@echo "  make locust           Chay 5 loai test tai he thong (Load/Stress/Spike/Soak/Breakpoint) + RED/USE/SLO + PNG chart"
	@echo "  make test-locust      Bat Locust Web UI tai http://127.0.0.1:8089"
	@echo "  make monitor-up       Bat stack monitoring (Grafana :3000, Console :9108, Prometheus :9090, Falco :8765)"
	@echo "  make monitor-down     Tat stack monitoring"
	@echo "  make monitor-ps       Xem trang thai stack monitoring"
	@echo "  make monitor-test-falco  Tao su kien thu nghiem de kiem tra canh bao Falco -> Grafana"
	@echo "  make down             Tat tat ca container"
	@echo "  make clean            Tat va xoa volumes DB"
	@echo ""
	@echo "Ghi chu: Neu cong 8080 dang ban, chay voi GATEWAY_PORT=18080 (vd: make up-all GATEWAY_PORT=18080)"

all: up-all

up: up-all

up-all:
	$(DC) up -d --build --wait
	@echo "Web UI san sang tai: http://127.0.0.1:$(WEB_PORT)"
	@echo "Gateway san sang tai: http://127.0.0.1:$(GATEWAY_PORT)/healthz"

up-db:
	$(DC) up -d --wait identity-db social-db chat-db minio

up-identity:
	$(DC) up -d --build --wait identity

up-social:
	$(DC) up -d --build --wait social

up-chat:
	$(DC) up -d --build --wait chat

up-gateway:
	$(DC) up -d --build --wait gateway
	@echo "Gateway san sang tai: http://127.0.0.1:$(GATEWAY_PORT)/healthz"

up-web:
	$(DC) up -d --build --wait web
	@echo "Web UI san sang tai: http://127.0.0.1:$(WEB_PORT)"

up-web-dev:
	@if [ ! -d webchat/web/node_modules ]; then npm --prefix webchat/web ci --no-audit --no-fund; fi
	VITE_API_BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) VITE_API_MODE=live VITE_WS_URL= \
		npm --prefix webchat/web run dev -- --host 127.0.0.1 --port $(VITE_PORT)

# Ten ngan tien tay cho tung service
db: up-db
identity: up-identity
social: up-social
chat: up-chat
gateway: up-gateway
web: up-web

down:
	$(DC) down --remove-orphans

clean:
	$(DC) down -v --remove-orphans

ps:
	$(DC) ps

logs:
	$(DC) logs -f --tail=100 $(S)

seed:
	$(DC) exec -e IDENTITY_SEED_TEST_USERS=true identity python scripts/seed.py

test:
	python3 webchat/scripts/check_domain_rules.py
	python3 webchat/contracts/check_shared.py
	npm --prefix webchat/web test -- --run
	npm --prefix webchat/web run build

test-ui:
	WEBCHAT_LIVE_GATEWAY_URL=http://127.0.0.1:$(GATEWAY_PORT) npm --prefix webchat/web run test:e2e:live

test-schema:
	BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) python3 webchat/apitest/schema_check.py

test-load:
	BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) WEB_URL=http://127.0.0.1:$(WEB_PORT) node webchat/apitest/load_smoke.mjs

test-benchmark:
	BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) COMPOSE_PROJECT=$(COMPOSE_PROJECT) COMPOSE_FILE=$(COMPOSE_FILE) node webchat/apitest/load_benchmark.mjs

test-e2e:
	cd webchat && RUN_FULL_E2E=1 RUN_UI_E2E=1 START_COMPOSE=0 BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) ./apitest/run.sh

test-identity-unit:
	cd webchat/services/identity && ruff check . && python3 -m pytest -v

test-identity-fuzz:
	schemathesis --config-file webchat/apitest/schemathesis.toml run webchat/contracts/openapi.yaml \
		--url http://127.0.0.1:$(GATEWAY_PORT) --include-tag Identity --checks all --max-examples 30 --suppress-health-check all

test-identity-security:
	BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) node webchat/apitest/security_identity_probe.mjs

test-identity-k6:
	docker run --rm --network host -v "$(CURDIR)/webchat/apitest:/scripts:ro" \
		-e BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) -e STRESS_VUS=$${STRESS_VUS:-20} -e STRESS_DURATION=$${STRESS_DURATION:-20s} \
		grafana/k6:0.54.0 run /scripts/k6_identity_stress.js

test-identity-chaos:
	BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) bash webchat/apitest/chaos_redis_outbox.sh

test-identity-perf:
	BASE_URL=http://127.0.0.1:$(GATEWAY_PORT) bash webchat/apitest/perf_identity_ab.sh

gen-newman:
	bash webchat/apitest/gen_newman_from_openapi.sh

test-newman-generated:
	npx --yes newman run webchat/apitest/generated/webchat.portman.postman_collection.json \
		-e webchat/apitest/environments/webchat.local.postman_environment.json \
		--folder "Integration Tests" --env-var "base_url=http://127.0.0.1:$(GATEWAY_PORT)" --bail
	npx --yes newman run webchat/apitest/generated/webchat.schemathesis_fuzz.postman_collection.json \
		-e webchat/apitest/environments/webchat.local.postman_environment.json \
		-d webchat/apitest/generated/schemathesis_newman_data.json \
		--folder "Integration Tests" --env-var "base_url=http://127.0.0.1:$(GATEWAY_PORT)" --bail

VENV_DIR ?= .venv
VENV_PY := $(CURDIR)/$(VENV_DIR)/bin/python
VENV_STAMP := $(VENV_DIR)/.ready

$(VENV_STAMP): webchat/services/identity/requirements-dev.txt webchat/apitest/requirements-locust.txt
	@if [ ! -x "$(VENV_PY)" ]; then python3 -m venv "$(VENV_DIR)"; fi
	@"$(VENV_PY)" -m pip install --quiet --upgrade pip
	@"$(VENV_PY)" -m pip install --quiet -r webchat/services/identity/requirements-dev.txt -r webchat/apitest/requirements-locust.txt pytest-cov matplotlib
	@touch "$@"

unit-test: $(VENV_STAMP)
	@GATEWAY_PORT=$(GATEWAY_PORT) WEB_PORT=$(WEB_PORT) "$(VENV_PY)" webchat/apitest/suite_report.py unit

integration-test: $(VENV_STAMP)
	@GATEWAY_PORT=$(GATEWAY_PORT) WEB_PORT=$(WEB_PORT) "$(VENV_PY)" webchat/apitest/suite_report.py integration

e2e-test: $(VENV_STAMP)
	@GATEWAY_PORT=$(GATEWAY_PORT) WEB_PORT=$(WEB_PORT) "$(VENV_PY)" webchat/apitest/suite_report.py e2e

locust: $(VENV_STAMP)
	@GATEWAY_PORT=$(GATEWAY_PORT) WEB_PORT=$(WEB_PORT) "$(VENV_PY)" webchat/apitest/suite_report.py locust

test-locust: $(VENV_STAMP)
	LOCUST_SCOPE=$${LOCUST_SCOPE:-all} "$(VENV_PY)" -m locust -f webchat/apitest/locustfile.py \
		--host http://127.0.0.1:$(GATEWAY_PORT) --web-port $${LOCUST_WEB_PORT:-8089}

test-locust-headless: $(VENV_STAMP)
	@mkdir -p webchat/apitest/reports
	LOCUST_SCOPE=$${LOCUST_SCOPE:-all} \
	LOCUST_MAX_ERROR_RATE=$${LOCUST_MAX_ERROR_RATE:-0.01} \
	LOCUST_MAX_P95_MS=$${LOCUST_MAX_P95_MS:-0} \
	LOCUST_MAX_P99_MS=$${LOCUST_MAX_P99_MS:-0} \
		"$(VENV_PY)" -m locust -f webchat/apitest/locustfile.py \
			--host http://127.0.0.1:$(GATEWAY_PORT) \
			--headless -u $${LOCUST_USERS:-20} -r $${LOCUST_SPAWN_RATE:-5} -t $${LOCUST_TIME:-20s} \
			--only-summary \
			--csv webchat/apitest/reports/locust \
			--html webchat/apitest/reports/locust_report.html

test-identity-hardcore: test-identity-unit test-identity-fuzz test-identity-security test-identity-k6 test-identity-chaos test-identity-perf

include webchat/apitest/features.mk

MONITOR_COMPOSE := docker compose -p $(COMPOSE_PROJECT)-mon -f webchat/docker-compose.monitoring.yml

.PHONY: monitor-up monitor-down monitor-ps monitor-test-falco

monitor-up:
	COMPOSE_PROJECT=$(COMPOSE_PROJECT) $(MONITOR_COMPOSE) up -d --force-recreate exporter falco prometheus grafana
	@echo "Grafana Dashboard:       http://127.0.0.1:3000/d/webchat-observability"
	@echo "Falco & Trace Console:   http://127.0.0.1:9108"
	@echo "Prometheus:              http://127.0.0.1:9090"

monitor-down:
	COMPOSE_PROJECT=$(COMPOSE_PROJECT) $(MONITOR_COMPOSE) down

monitor-ps:
	COMPOSE_PROJECT=$(COMPOSE_PROJECT) $(MONITOR_COMPOSE) ps

monitor-test-falco:
	docker exec webchat-identity-1 sh -c "cat /etc/hostname >/dev/null && echo FALCO_TEST_SHELL_TRIGGERED"
