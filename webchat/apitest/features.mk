# Modular feature-scoped Integration (int-*) & E2E (e2e-*) targets
# Included from root Makefile; override GATEWAY_PORT / WEB_PORT / SPEC / GREP as needed.

BASE_URL_ARG := http://127.0.0.1:$(GATEWAY_PORT)
WEB_URL_ARG := http://127.0.0.1:$(WEB_PORT)
NEWMAN_ENV := webchat/apitest/environments/webchat.local.postman_environment.json

.PHONY: int-schema int-security int-oauth-tts int-social-chat int-chaos \
        e2e-auth e2e-security e2e-oauth-tts e2e-social e2e-chat \
        e2e-contract e2e-chaos e2e-ui e2e-smoke

# --- Integration targets (nhanh theo tung thanh phan / ha tang) ---
int-schema:
	BASE_URL=$(BASE_URL_ARG) python3 webchat/apitest/schema_check.py

int-security:
	BASE_URL=$(BASE_URL_ARG) node webchat/apitest/security_identity_probe.mjs

int-oauth-tts:
	BASE_URL=$(BASE_URL_ARG) WEB_URL=$(WEB_URL_ARG) node webchat/apitest/live_google_azure_probe.mjs

int-social-chat:
	BASE_URL=$(BASE_URL_ARG) node webchat/apitest/integration_social_chat_probe.mjs

int-chaos:
	BASE_URL=$(BASE_URL_ARG) COMPOSE_PROJECT=$(COMPOSE_PROJECT) bash webchat/apitest/chaos_redis_outbox.sh
	BASE_URL=$(BASE_URL_ARG) COMPOSE_PROJECT=$(COMPOSE_PROJECT) bash webchat/apitest/chaos_cross_service.sh

# --- E2E targets (nhanh theo tung tinh nang nguoi dung) ---
e2e-auth: int-schema
	npx --yes newman run webchat/apitest/collections/01_auth.postman_collection.json \
		-e $(NEWMAN_ENV) --env-var "base_url=$(BASE_URL_ARG)" --bail
	BASE_URL=$(BASE_URL_ARG) node webchat/apitest/e2e_identity_flow.mjs

e2e-security: int-security

e2e-oauth-tts: int-oauth-tts
	WEBCHAT_LIVE_GATEWAY_URL=$(BASE_URL_ARG) WEBCHAT_LIVE_WEB_URL=$(WEB_URL_ARG) \
		npm --prefix webchat/web run test:e2e:live -- -g "Google OAuth"

e2e-social:
	@WORK_ENV=$$(mktemp /tmp/webchat-social-env-XXXXXX.json); \
	trap 'rm -f "$$WORK_ENV"' EXIT; \
	cp $(NEWMAN_ENV) "$$WORK_ENV"; \
	npx --yes newman run webchat/apitest/collections/01_auth.postman_collection.json \
		-e "$$WORK_ENV" --export-environment "$$WORK_ENV" --env-var "base_url=$(BASE_URL_ARG)" --bail; \
	npx --yes newman run webchat/apitest/collections/02_social.postman_collection.json \
		-e "$$WORK_ENV" --env-var "base_url=$(BASE_URL_ARG)" --bail

e2e-chat:
	@WORK_ENV=$$(mktemp /tmp/webchat-chat-env-XXXXXX.json); \
	trap 'rm -f "$$WORK_ENV"' EXIT; \
	cp $(NEWMAN_ENV) "$$WORK_ENV"; \
	npx --yes newman run webchat/apitest/collections/01_auth.postman_collection.json \
		-e "$$WORK_ENV" --export-environment "$$WORK_ENV" --env-var "base_url=$(BASE_URL_ARG)" --bail; \
	npx --yes newman run webchat/apitest/collections/02_social.postman_collection.json \
		-e "$$WORK_ENV" --export-environment "$$WORK_ENV" --env-var "base_url=$(BASE_URL_ARG)" --bail; \
	npx --yes newman run webchat/apitest/collections/03_chat.postman_collection.json \
		-e "$$WORK_ENV" --env-var "base_url=$(BASE_URL_ARG)" --bail
	BASE_URL=$(BASE_URL_ARG) node webchat/apitest/ws/e2e_chat_flow.mjs
	BASE_URL=$(BASE_URL_ARG) node webchat/apitest/integration_social_chat_probe.mjs

e2e-contract: int-schema
	npx --yes newman run webchat/apitest/generated/webchat.portman.postman_collection.json \
		-e $(NEWMAN_ENV) --folder "Integration Tests" --env-var "base_url=$(BASE_URL_ARG)" --bail
	npx --yes newman run webchat/apitest/generated/webchat.portman.postman_collection.json \
		-e $(NEWMAN_ENV) --folder "Variation Tests" --env-var "base_url=$(BASE_URL_ARG)" --bail
	npx --yes newman run webchat/apitest/generated/webchat.schemathesis_fuzz.postman_collection.json \
		-e $(NEWMAN_ENV) -d webchat/apitest/generated/schemathesis_newman_data.json \
		--folder "Integration Tests" --env-var "base_url=$(BASE_URL_ARG)" --bail

e2e-chaos: int-chaos

e2e-ui:
	WEBCHAT_LIVE_GATEWAY_URL=$(BASE_URL_ARG) WEBCHAT_LIVE_WEB_URL=$(WEB_URL_ARG) \
		npm --prefix webchat/web run test:e2e:live -- $(SPEC) $(if $(GREP),-g "$(GREP)",)

e2e-smoke: int-schema
	BASE_URL=$(BASE_URL_ARG) node webchat/apitest/e2e_identity_flow.mjs
	BASE_URL=$(BASE_URL_ARG) node webchat/apitest/ws/e2e_chat_flow.mjs
