# Lambda S3 Files write-back benchmark harness
#
# Required env (export before invoking):
#   AWS_REGION   — e.g. us-east-1
#   BUCKET_NAME  — globally-unique S3 bucket name
# Optional env:
#   STACK_NAME   — defaults to lambda-s3-files-bench
#   N            — number of benchmark runs (default 200)

STACK_NAME ?= lambda-s3-files-bench
N ?= 200
REGION ?= $(AWS_REGION)

.PHONY: help deploy bench plot clean destroy

## help: Show available targets
help:
	@grep -E '^## ' Makefile | sed 's/## //'

## deploy: Build and deploy the SAM stack (requires AWS_REGION + BUCKET_NAME)
deploy:
	@if [ -z "$(BUCKET_NAME)" ]; then echo "BUCKET_NAME is required"; exit 1; fi
	@if [ -z "$(REGION)" ]; then echo "AWS_REGION is required"; exit 1; fi
	sam build
	sam deploy \
		--stack-name $(STACK_NAME) \
		--region $(REGION) \
		--capabilities CAPABILITY_IAM \
		--no-confirm-changeset \
		--resolve-s3 \
		--parameter-overrides BucketName=$(BUCKET_NAME)

## bench: Run N benchmark iterations (default N=200; override with `make bench N=500`)
bench:
	N=$(N) STACK_NAME=$(STACK_NAME) node bin/bench.mjs

## plot: Render histogram + CDF SVG from the most recent CSV in out/
plot:
	node bin/plot.mjs

## clean: Remove generated CSVs and SVGs (keeps out/.gitkeep)
clean:
	find out -type f \( -name 'bench-*.csv' -o -name 'bench-*.svg' \) -delete

## destroy: Tear down the SAM stack
destroy:
	@if [ -z "$(REGION)" ]; then echo "AWS_REGION is required"; exit 1; fi
	sam delete --stack-name $(STACK_NAME) --region $(REGION) --no-prompts
