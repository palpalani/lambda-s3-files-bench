# lambda-s3-files-bench

A reproducible benchmark harness for **AWS Lambda S3 Files** write-back visibility delay. Two Lambda functions mount the same S3 bucket as a POSIX filesystem; one writes a marker file, the other polls until the file becomes visible. The harness records the wall-clock delta and emits a CSV plus an SVG chart.

**Last updated:** 2026-05-02
**Companion post:** [AWS Lambda S3 Files: POSIX Mount for S3, ~13x Cheaper Than EFS — and the 6 Limits to Know](https://www.factualminds.com/blog/aws-lambda-s3-files-vs-efs-cost-and-limits/)

---

## What this measures

AWS announced [Lambda S3 Files](https://aws.amazon.com/about-aws/whats-new/2026/04/aws-lambda-amazon-s3/) on April 21, 2026. AWS docs and the [awsfundamentals.com analysis](https://awsfundamentals.com/blog/aws-s3-files) describe a "~60 second write-back delay": writes from one Lambda may not be visible to another Lambda mounting the same bucket for up to ~60 seconds.

This harness measures that delay empirically. For each of N runs:

1. **Writer** Lambda calls `fs.writeFile('/mnt/s3files/<key>', <payload>)` and records `writtenAt = Date.now()` immediately before the call.
2. **Reader** Lambda (a separate function, separate VPC ENI) polls `/mnt/s3files/<key>` every 250 ms with `fs.access()` + `fs.readFile()`. The first iteration where the file exists *and* its parsed JSON matches `runId` and `writtenAt` records `firstReadAt`.
3. The driver computes `delay_ms = firstReadAt - writtenAt` and writes one CSV row per run.

It **does not** measure: cross-AZ behavior, cross-region replication delay, advisory-lock semantics, atomic-rename visibility, or behavior under sustained write throughput. See `## Limitations` below.

---

## Architecture

```
   +-------------+       Invoke        +----------------+
   | bin/bench   | ------------------> | Writer Lambda  |
   |   (laptop)  |                     | VPC, S3 mount  |
   +------+------+                     +-------+--------+
          |                                    |
          | Invoke                             | fs.writeFile
          v                                    v
   +----------------+                  +-----------------+
   | Reader Lambda  | <-- mount  ----- |  S3 bucket      |
   | VPC, S3 mount  |                  |  (gateway VPCe) |
   +----------------+                  +-----------------+
          |
          v
   out/bench-<ts>.csv  ->  bin/plot.mjs  ->  out/bench-<ts>.svg
```

Both Lambdas live in the same private subnet, share an S3 Gateway VPC Endpoint, and mount the same bucket at `/mnt/s3files`. They are independent invocations — there is no shared in-process cache. The driver is a Node.js script that runs from your machine.

---

## Prerequisites

- **AWS account** with permission to create VPCs, Lambda functions, IAM roles, and S3 buckets.
- **AWS CLI v2** with credentials configured (`aws sts get-caller-identity` should work).
- **AWS SAM CLI** `>= 1.131` (`sam --version`).
- **Node.js 22+** (`node --version`).
- **A region with Lambda S3 Files support.** As of the April 21, 2026 launch, see the [What's New post](https://aws.amazon.com/about-aws/whats-new/2026/04/aws-lambda-amazon-s3/) for the current region list. `us-east-1`, `us-west-2`, and `eu-west-1` are the safe defaults.
- **A globally-unique S3 bucket name** that does not yet exist in your account. The SAM template creates the bucket — pick something like `lambda-s3-files-bench-<your-handle>-<region>`.

---

## Quickstart

```bash
# 1. Install Node deps
npm install

# 2. Set required env (or export from your shell profile)
export AWS_REGION=us-east-1
export BUCKET_NAME=lambda-s3-files-bench-yourhandle-us-east-1

# 3. Deploy the SAM stack (creates VPC, two Lambdas, S3 bucket, SQS queue)
make deploy

# 4. Run the benchmark (default N=200, ~7 minutes wall time at 2s spacing)
make bench

# Or run a smaller smoke test first:
make bench N=10

# 5. Plot the results — picks the most recent CSV in out/
make plot

# 6. Tear down when finished
make destroy
```

The CSV lands at `out/bench-<UTC-timestamp>.csv`. Schema:

```
run_id,written_at,first_read_at,delay_ms,attempts,succeeded
```

- `run_id` — UUID v4 generated per run.
- `written_at` — epoch milliseconds at the moment the Writer called `fs.writeFile`.
- `first_read_at` — epoch milliseconds at the Reader's first successful match.
- `delay_ms` — `first_read_at - written_at`.
- `attempts` — Reader poll attempts before success (250 ms apart by default).
- `succeeded` — `true` if the Reader observed the file before its `deadline_ms` timeout (default 180000 = 3 min); `false` otherwise.

---

## What you should see

Based on AWS's stated ~60 second write-back behavior, a healthy 200-run benchmark should produce:

- p50 in the 30-60 s range
- p95 in the 50-80 s range
- p99 in the 70-95 s range
- A small number of outliers > 90 s (the harness flags any run with `delay_ms > 90000` in the summary block)

The included `out/bench-sample.csv` is **synthetic seeded data**, not real measurements — it exists so you can exercise `make plot` without first running the full deploy. Its summary statistics (p50 ~43 s, p95 ~85 s, p99 ~112 s) are illustrative of the *shape* the harness reports, not values AWS or FactualMinds has measured.

To capture real numbers, run `make bench N=200` against your own deployment and treat the resulting `bench-<timestamp>.csv` as the ground truth for your account, region, and time window.

---

## Cost note

Rough cost for a single `N=200` benchmark run in `us-east-1` (May 2026 list price):

| Resource                              | Approx cost      |
| ------------------------------------- | ---------------- |
| Lambda invocations (400 invocations, 512 MB, ~3 s avg) | ~$0.01 |
| S3 PUT/GET requests (~600 ops)        | < $0.01          |
| S3 storage (200 small objects, 7-day lifecycle) | < $0.01 |
| VPC + S3 Gateway Endpoint             | $0.00 (no NAT)   |
| SQS (provisioned, no traffic)         | $0.00            |
| **Total per run**                     | **< $0.05**      |

Idle cost between runs is essentially zero — the only standing resource is the S3 bucket (a few cents per month for sample-CSV-sized data). Run `make destroy` after your benchmark window to remove the VPC/ENI.

---

## Reproduce

To reproduce the dataset that the [companion blog post](https://www.factualminds.com/blog/aws-lambda-s3-files-vs-efs-cost-and-limits/) cites:

```bash
git clone https://github.com/factualminds/lambda-s3-files-bench
cd lambda-s3-files-bench
npm install

export AWS_REGION=us-east-1
export BUCKET_NAME=<your-unique-bucket-name>

make deploy
make bench N=200
make plot
```

Expected wall time: ~7 minutes for N=200 at the default `SPACING_MS=2000`. The driver prints rolling p50/p95/p99 to stderr after every run so you can sanity-check progress.

To increase the run count, override `N`:

```bash
make bench N=500       # ~17 minutes
make bench N=1000      # ~33 minutes
```

To change spacing or the per-run deadline:

```bash
SPACING_MS=5000 DEADLINE_MS=300000 make bench N=200
```

---

## Limitations

This harness is deliberately scoped narrowly. It does **not** cover:

- **Cross-AZ behavior.** Both Lambdas land in a single private subnet (one AZ). The cross-AZ visibility window may differ.
- **Cross-region behavior.** The bucket and both Lambdas are in the same region.
- **Advisory locks.** A separate harness should test `flock()` semantics on S3 Files; the AWS announcement says advisory locks do not work across clients, and that claim is worth a dedicated experiment.
- **Atomic rename visibility.** Same — write the test as a separate harness so the result is independently citable.
- **Sustained write throughput.** This benchmark writes one small JSON object per run with 2 s spacing. Burst-write or high-concurrency behavior may have different visibility characteristics.
- **Different payload sizes.** Default payload is 256 bytes (small-file cache tier). The streaming-tier (>= 1 MiB) write-back behavior is not measured here. Override with `PAYLOAD_BYTES=1500000 make bench` if you want a streaming-tier sample, but be aware the cost will rise.
- **Windows runners.** The driver uses POSIX-style paths in the Lambdas; the laptop-side script is portable but only tested on macOS and Linux.

When the post quotes a number from this harness, the engagement shape is "first-party benchmark, FactualMinds, single-region, single-AZ, 256-byte payload, N=200." Everything outside that shape is out of scope here.

---

## What may need adjustment before first deploy

The exact CloudFormation/SAM property names for Lambda S3 Files were still in flux as of 2026-05-02. The template uses `FileSystemConfigs[].Arn` + `LocalMountPath` (the EFS-style shape called out in the AWS announcement). If `sam deploy` rejects those property names, the most likely deltas are:

1. **`FileSystemConfigs[].Arn`** may need to be renamed to `FileSystemConfigs[].Source` or similar.
2. **`FileSystemConfigs[].LocalMountPath`** may need to be `MountPoint`.
3. **`arn:aws:s3:::<bucket>`** as the mount source ARN may need a different namespace (e.g. `arn:aws:s3files:...`).

There is a `# NOTE:` block at the top of `template.yaml` flagging these. Check the [latest CloudFormation reference for `AWS::Lambda::Function`](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-lambda-function.html) when the deploy fails on property validation, and update the two `FileSystemConfigs` blocks (Writer + Reader) accordingly.

You also need to set:

- `AWS_REGION` — pick a region in the supported list.
- `BUCKET_NAME` — must be globally unique. The template creates the bucket; if the name collides, deploy fails.
- (Optional) `STACK_NAME` — defaults to `lambda-s3-files-bench`.

---

## Versions tested

The harness was authored against the following versions (May 2, 2026). Behavior with newer versions is expected to be compatible but is not regression-tested.

| Component               | Version     |
| ----------------------- | ----------- |
| Node.js                 | 22.13       |
| AWS SAM CLI             | 1.135       |
| AWS CLI                 | 2.18        |
| `@aws-sdk/client-lambda` | 3.658       |
| `@aws-sdk/client-cloudformation` | 3.658 |
| Lambda runtime          | nodejs22.x  |
| Lambda architecture     | arm64       |
| Region                  | us-east-1   |

---

## What to do this week

If you are evaluating Lambda S3 Files for a workload that depends on cross-Lambda visibility:

1. `make deploy` to your account.
2. `make bench N=200` to capture a baseline distribution for your region.
3. Compare your p95 and p99 to the latency budget of the workload you are considering moving. If the workload has any sub-60-second handoff between Lambdas, the filesystem path is not a fit — use SQS, EventBridge, or Step Functions for the signal channel and treat S3 Files as data storage only.
4. `make destroy` to release the VPC + S3 bucket.

If you find the distribution differs materially from what AWS documented, that is itself useful data — open an issue with the CSV attached.
