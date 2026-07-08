.PHONY: install export import typecheck lint format list-spaces

install:
	npm install

export:
	npm run export

import:
	npm run import

typecheck:
	npm run typecheck

lint:
	npx @biomejs/biome check src/

format:
	npx @biomejs/biome check --write src/

list-spaces:
	npm run list-spaces
