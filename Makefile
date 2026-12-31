export UV_CACHE_DIR ?= $(CURDIR)/.uv_cache
export npm_config_cache ?= $(CURDIR)/.npm_cache
-include .env
export MAX_UPLOAD_MB
export VOICE_DEVICE ?= auto
BIN=.venv/bin
.PHONY: setup dev test lint format build
setup:
	uv venv --allow-existing --python 3.12 .venv
	uv pip install -r backend/requirements.txt
	npm --prefix frontend ci --no-audit --no-fund
dev:
	@set -e; $(BIN)/uvicorn backend.app:app --reload --reload-dir backend & api=$$!; trap 'kill $$api 2>/dev/null || true' EXIT INT TERM; npm --prefix frontend run dev
test:
	$(BIN)/python -m pytest -q backend
	npm --prefix frontend test
lint:
	$(BIN)/ruff check backend
	$(BIN)/ruff format --check backend
	npm --prefix frontend run lint
format:
	$(BIN)/ruff format backend
	cd frontend && node_modules/.bin/prettier --write src
build:
	npm --prefix frontend run build

export CREPE_MODEL ?= tiny
export VOICE_THRESHOLD ?= 0.45
export TORCH_HOME ?= $(CURDIR)/.torch_cache
.PHONY: models
models:
	ffmpeg -version >/dev/null
ifeq ($(shell uname -s),Darwin)
	@$(BIN)/python -c 'import platform,sys; sys.exit(0 if platform.machine()=="arm64" else "Use native arm64 Python on Apple Silicon.")'
else
	uv pip install --index https://download.pytorch.org/whl/cpu torch==2.6.0+cpu torchaudio==2.6.0+cpu
endif
	uv pip install -c backend/requirements.txt -r backend/models.txt
	$(BIN)/python -m backend.models

export JOB_TTL_SECONDS ?= 3600
export JOB_TIMEOUT_SECONDS ?= 1800
.PHONY: check-models cleanup evaluate
check-models:
	$(BIN)/python -m backend.availability
cleanup:
	$(BIN)/python -m backend.storage
evaluate:
	$(BIN)/python -m backend.evaluate

.PHONY: smoke
smoke: check-models
	$(BIN)/python -m pytest -qs backend/model_smoke.py
