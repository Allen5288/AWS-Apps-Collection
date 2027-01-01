# AWS Deployment Project Collections

> **Live Interactive Showcase:** [allen5288.github.io/AWS-Apps-Collection](https://allen5288.github.io/AWS-Apps-Collection/) · **Main Portfolio:** [allen5288.github.io](https://allen5288.github.io/)

A comprehensive collection of AWS serverless applications and deployment examples, showcasing various AWS services, architectures, and deployment patterns.

## 🎯 Overview

This repository contains multiple AWS-based projects demonstrating different serverless architectures, services, and deployment strategies. Each project is designed to showcase specific AWS capabilities and can serve as learning examples or starter templates for your own AWS deployments.

## 📂 Projects

### 00 - Async User Register API

**Technology Stack**: TypeScript, Serverless Framework, AWS Lambda, DynamoDB, SNS, SQS, WebSocket  
**Architecture**: Event-driven serverless application with asynchronous processing

A sophisticated serverless API demonstrating asynchronous user registration and real-time messaging capabilities.

**Key Features**:

- Asynchronous user registration with SNS
- Real-time message boards with WebSocket support
- Event-driven architecture using SQS and SNS
- DynamoDB for data persistence
- RESTful API with proper HTTP status codes

**AWS Services Used**:

- AWS Lambda (Compute)
- Amazon DynamoDB (Database)
- Amazon SNS (Simple Notification Service)
- Amazon SQS (Simple Queue Service)
- API Gateway (HTTP API & WebSocket)

[📖 View Project Details](./00%20-%20AsyncUserRegisterApi/README.md)

---

### 01 - Social Post App Sample Structure - S3Lambda

**Technology Stack**: Node.js, Express.js, MongoDB, Serverless Framework  
**Architecture**: Traditional web application with serverless deployment capabilities

A full-featured social media application built with modern web technologies and prepared for serverless deployment.

**Key Features**:

- User authentication with JWT
- Complete CRUD operations for posts
- Security middleware (Helmet, CORS, Rate Limiting)
- Comprehensive logging and monitoring
- Input validation and error handling
- Test suite with Jest

**AWS Services Used**:

- AWS Lambda (Compute)
- Amazon S3 (Storage)
- API Gateway (HTTP API)

[📖 View Project Details](./01%20-%20SocialPostAppSampleStructure%20-%20S3Lambda/README.md)

---

### 02 - Static Site on S3 + CloudFront

**Technology Stack**: CloudFormation, Amazon S3, Amazon CloudFront, Amazon Route 53, AWS Certificate Manager, AWS WAF, AWS CLI
**Architecture**: Static website hosted on a private S3 bucket, served worldwide through CloudFront with Origin Access Control (OAC), on a custom domain with an ACM certificate

A small-business website (demo bakery) hosted as static files: no servers, no database, and a bill that stays inside the free tier at small scale.

**Key Features**:

- Private S3 bucket (Block Public Access on, versioning on) — nothing is public except through CloudFront
- CloudFront distribution with OAC (SigV4) — the bucket only answers CloudFront
- HTTPS redirect, compression, SPA-style 404 → index.html fallback
- Custom domain: ACM certificate in us-east-1 (as CloudFront requires) + Route 53 alias record — $0.50/month for the hosted zone, certificate free
- Deploy script: validate template, deploy stack, sync site, invalidate only changed paths
- Cache tuning (Day 3): per-type cache headers (1-day pages, 1-year immutable hashed assets), `assets/*` 1-year TTLs, `--full-invalidate` / `--no-invalidate` flags
- WAF + access logging (Day 4): optional WAF web ACL (rate limit + managed rules, us-east-1) and CloudFront/S3 access logs to a separate log bucket with 90-day expiry
- Cost + cleanup (Day 5, case finished): cost at five traffic levels ($0.50/month with a domain until free allowances are passed) and `cleanup.sh` removing all three stacks and both buckets in detach-first order (dry-run by default)

**AWS Services Used**:

- Amazon S3 (Storage)
- Amazon CloudFront (CDN)
- Amazon Route 53 (DNS)
- AWS Certificate Manager (TLS certificates)

[📖 View Project Details](./02%20-%20StaticSite-CloudFront/README.md)

---


### 03 - Order Webhook API

**Technology Stack**: AWS SAM, API Gateway (HTTP API), AWS Lambda (Node.js 20, arm64), Amazon DynamoDB, Amazon SQS
**Architecture**: A POS or online store POSTs each order to a webhook endpoint; Lambda validates it and stores it in DynamoDB exactly once, however many times the webhook is retried

A small cafe / retail shop takes orders from several systems, and each one retries its webhook when the network hiccups. This case builds the receiving end so one order can never land twice — and a sender reusing an order id for a different order gets a `409`, not a silent overwrite.

**Key Features**:

- Idempotent intake (Day 1): conditional DynamoDB write on `SHOP#<shopId>` / `ORDER#<orderId>` — first delivery `201`, exact retry `200 duplicate: true`, same id with different contents `409`
- Money in integer cents, line items must sum to the total; unknown fields dropped, minimal personal data stored
- Shared-secret header auth (HTTP APIs do not support API keys), constant-time compare, secret as a `NoEcho` parameter — never committed
- Read side + forward-only status flow (Day 2): list newest first with cursor pagination, get one, `received -> preparing -> ready -> collected` guarded by a conditional update
- Kitchen notification (Day 3): intake publishes each new order once to a standard SQS queue; a consumer Lambda marks it notified idempotently, poison messages reach a dead-letter queue after 3 receives, and a failed publish is recovered by the sender's exact retry
- Least-privilege function policies (table-scoped DynamoDB actions; `SendMessage` on the kitchen queue only), API throttling, capped Lambda concurrency, 14-day access logs with no request body
- Operations (Day 4): eight CloudWatch alarms (API 5xx, 429s, 401s, Lambda throttles, consumer errors, kitchen queue age, DLQ depth at 1 message) to one SNS topic with optional email, a dashboard, log metric filters, a runbook, and sender retry/backoff rules
- Cost + retention + cleanup (Day 5, case finished): tested cost model (~US$0.016 variable per 1,000 orders; US$3.80/month dashboard+alarms fixed line dominates, before free allowances), 90-day DynamoDB TTL retention on stored orders, dry-run-by-default cleanup.sh, and a first-deploy checklist
- No dependencies: the AWS SDK v3 bundled with the Lambda runtime is required lazily, so tests run offline with `node --test` (63 tests)

**AWS Services Used**:

- API Gateway (HTTP API)
- AWS Lambda (Compute)
- Amazon DynamoDB (Database)
- Amazon SQS (Kitchen notification queue + dead-letter queue)
- Amazon CloudWatch (Access logs, alarms, dashboard, log metric filters) + Amazon SNS (alarm notifications)

[📖 View Project Details](./03%20-%20OrderWebhookApi/README.md)

---


### 04 - Invoice Inbox API

**Technology Stack**: AWS SAM, API Gateway (HTTP API), AWS Lambda (Node.js 20, arm64), Amazon S3, Amazon DynamoDB, Amazon SQS, Amazon Textract
**Architecture**: A bookkeeping firm receives supplier invoices; the API validates the metadata, records each invoice exactly once in DynamoDB, and returns a short-lived presigned PUT so the file goes straight to a private S3 bucket

The same supplier invoice arriving by email and through a portal is how small businesses pay twice. This case builds the receiving end so that cannot happen quietly — and catches a mistyped ABN at intake instead of at BAS time. **Day 5 of 5 — case complete, not deployed.**

**Key Features**:

- Upload slots (Day 1): `POST /upload-slots` validates invoice metadata (ABN checksum, integer cents, GST within total, real dates, PDF/PNG/JPEG with matching content type, 10 MB cap), records the invoice as `received`, and returns a 15-minute presigned PUT for one firm-scoped S3 key
- Duplicate detection (Day 1): fingerprint of supplier + invoice number + amount + currency, normalised for formatting; record and duplicate guard written in one conditional DynamoDB transaction — a duplicate is a `409` naming the existing invoice
- Read side (Day 2): `GET /invoices` (firm-scoped, status filter, opaque cursor pagination — filtered pages can be short, follow `nextCursor`) and `GET /invoices/{invoiceId}`; another firm's id answers the same `404` as an unknown id
- Status moves (Day 2): `POST /invoices/{invoiceId}/status`, forward-only `received -> processing -> approved / rejected`, enforced by a conditional DynamoDB update so racing reviewers cannot both win (`409` with current status + allowed moves); rejection requires a reason; append-only `statusHistory`
- Private, versioned, encrypted S3 bucket (Block Public Access on); least-privilege per-function policies (HTTP function: own table, `firms/*` PUTs only, no `GetObject`; processor: table update + `firms/*` head only, no secret); shared-secret header auth as a `NoEcho` parameter; API throttling; 14-day access logs with no request body
- Landed-file verification (Day 3): an S3 `ObjectCreated` notification under `firms/` invokes a separate processor Lambda that heads the landed object and checks size, content type and declared SHA-256 against the upload slot — match moves `received -> processing`, mismatch rejects with every reason; re-delivery of the same object version is idempotent, and the verdict is stored on the record
- Extraction + reconciliation (Day 4): a verified invoice is queued (SQS + dead-letter queue) for a worker that reads supplier/number/dates/total/GST off the file (Textract `AnalyzeExpense` behind a seam) and reconciles them against the declared metadata — `matched` or `needs-review` with every disagreement listed, still in `processing` for a human to approve; at-least-once delivery is idempotent and the first verdict wins
- Operations (Day 5): six CloudWatch alarms (DLQ, queue age, per-function errors, API 5xx) on one SNS topic + a dashboard; S3 lifecycle expires only noncurrent versions — approved invoices are never auto-deleted; dry-run-first cleanup script for abandoned slots and rejected invoices past the dispute window; cost model with labelled assumptions (≈ USD 8.81/month at 500 invoices/month, extraction-dominated); runbook in `OPERATIONS.md`
- No dependencies: the AWS SDK v3 bundled with the Lambda runtime is required lazily, so tests run offline with `node --test`

**AWS Services Used**:

- API Gateway (HTTP API)
- AWS Lambda (Compute)
- Amazon S3 (Private invoice file storage, presigned uploads)
- Amazon DynamoDB (Invoice records + duplicate guards)
- Amazon SQS (Extraction queue + dead-letter queue)
- Amazon Textract (Invoice field extraction)
- Amazon CloudWatch + SNS (Alarms and dashboard)

[📖 View Project Details](./04%20-%20InvoiceInboxApi/README.md)

---

### 05 - Strata Maintenance API

**Technology Stack**: AWS SAM, API Gateway (HTTP API), AWS Lambda (Node.js 20, arm64), Amazon DynamoDB, Amazon S3, Amazon SNS, Amazon CloudWatch, Amazon EventBridge
**Architecture**: Residents lodge maintenance requests for a strata building; Lambda validates each one, derives urgency from the category, and records it in DynamoDB exactly once while it is open, so the manager triages one trustworthy queue

The expensive strata failures are quiet ones: a burst pipe filed as "low" because the resident was being polite, the same leak lodged three times and sent to three plumbers, a safety fault buried under cleaning requests. This case builds the intake so those cannot happen quietly. **Day 5 of 5 — case complete: intake, read side, status workflow, photo upload slots, notifications, alarms, retention and an operations runbook, not deployed.**

**Key Features**:

- Create / list / get requests (Day 1): `POST /requests`, `GET /requests?buildingId=` (triage-sorted, opaque cursor pagination), `GET /requests/{requestId}`; another building's id answers the same `404` as an unknown id
- Category sets an urgency floor: `water-leak`, `electrical` and `lift` are always `urgent` whatever the resident selects, with `requestedUrgency` and `raisedByCategory` kept on the record; `electrical` and `lift` also raise a `safetyFlag` (someone could be hurt now, not just property damage)
- Duplicate open requests are a `409`: fingerprint of building + unit + category + normalised title, record and guard written in one conditional DynamoDB transaction, and the `409` names the existing request
- Triage order: safety first, then urgency, then oldest first; validation reports every field error at once and unknown fields are dropped
- Status workflow (Day 2): `PATCH /requests/{id}/status` (manager credential only; resident credential gets `403`) moves `lodged -> triaged -> scheduled -> in-progress -> completed` or `cancelled`, one guarded step at a time — illegal moves and stale views are `409` with `allowedTransitions`, scheduling needs a future time, closing needs a note, and every move appends to the request history
- Conditional updates stop two managers overwriting each other; completing/cancelling deletes the duplicate guard in the same transaction, so a recurring fault can be lodged again
- Photo upload slots (Day 3): resident declares image type + exact size, gets a 15-minute presigned PUT to a private S3 bucket under a server-chosen key; the photo is only shown after the confirm step verifies the landed object matches the declaration (mismatch is `422` and the object is deleted), and the manager downloads via a 5-minute presigned GET
- Notifications and alarms (Day 4): safety-flagged and urgent requests publish to the manager SNS topic on lodgement (a publish failure never fails the lodgement — it is reported on the `201`), routine requests batch into a scheduled daily digest (second function, 24-hour window, quiet days send nothing), and CloudWatch alarms on API 5xx and both functions' errors go to a separate alarm topic; messages carry no resident name, email or description
- Operations and close (Day 5): completed/cancelled requests expire two years after closing via DynamoDB TTL (stamped in the same conditional write; open requests carry no expiry, so TTL cannot delete an open job), photos expire 730 days after upload via S3 lifecycle, and the table/bucket are retained on stack deletion with a dry-run-by-default cleanup script; `OPERATIONS.md` holds the first-deploy checklist, alarm response, secret rotation and a cost model on labelled assumptions (under about $0.50/month at one-building scale, dominated by the three alarms)
- Least-privilege function policies (own table only, no Scan; own bucket `buildings/*` prefix only, no ListBucket; publish to the manager topic only; the digest function is Query + Publish and never sees the role secrets), per-role secret header auth as `NoEcho` parameters, API throttling, 14-day access logs with no request body
- No dependencies: the AWS SDK v3 bundled with the Lambda runtime is required lazily, so tests run offline with `node --test` (88 tests)

**AWS Services Used**:

- API Gateway (HTTP API)
- AWS Lambda (Compute)
- Amazon DynamoDB (Maintenance requests + duplicate guards)
- Amazon S3 (Private photo bucket, presigned upload/download)
- Amazon SNS (Immediate manager notifications, daily digest, alarm topic)
- Amazon CloudWatch (API 5xx and function-error alarms)
- Amazon EventBridge (Daily digest schedule)

[📖 View Project Details](./05%20-%20StrataMaintenanceApi/README.md)

---

### 06 - Certificate Expiry API

**Technology Stack**: AWS SAM, API Gateway (HTTP API), AWS Lambda (Node.js 20, arm64), Amazon DynamoDB, Amazon S3, Amazon SNS, Amazon EventBridge, Amazon CloudWatch
**Architecture**: A small trade firm records every licence, insurance policy, vehicle rego and safety certificate it must keep current; Lambda stores each one exactly once in DynamoDB, reads the register back soonest-expiry first with a derived action-required flag, puts the paper itself on file in a private S3 bucket via presigned upload slots, and a scheduled daily check publishes only newly action-required and newly expired certificates to SNS

The failure this case targets is quiet: a licence or insurance policy lapses and nobody notices until a client, insurer or site inspector asks, by which time renewing takes weeks the firm does not have. **Day 4 of 5 — register, renewal supersede and retire, document upload slots, scheduled warnings and alarms, not deployed.**

**Key Features**:

- Record / list / get certificates (Day 1): `POST /certificates`, `GET /certificates?businessId=` (soonest expiry first, bucket and action-required filters, cursor pagination), `GET /certificates/{certificateId}`; another business's id answers the same `404` as an unknown id
- Derived on every read, never stored: `daysUntilExpiry` (whole days, date-only maths), `bucket` (`expired` / `due-7` / `due-30` / `due-90` / `current`) and `actionRequired`, so the view can never go stale overnight; `asOf` previews a future day
- Warning windows match the paper: insurance and trade licences warn 60 days out (quotes and paperwork take weeks), vehicle rego 14 days (payable same day), the rest 30 days, overridable per record with `leadDays`
- Duplicate records are a `409`: fingerprint of business + holder + type + expiry date, record and guard written in one conditional DynamoDB transaction, and the `409` names the existing record; a renewal has a new expiry date and never collides
- Validation reports every field error at once, unknown fields are dropped, dates must be real calendar dates, and an expiry more than 10 years out is treated as a typo; already-expired certificates can still be recorded, because that is how a lapse gets noticed
- Renewal supersede + retire (Day 2): `POST /certificates/{certificateId}/renew` writes the new record and its guard, marks the old record superseded and removes the old guard in one conditional DynamoDB transaction (all four writes land or none do); `POST /certificates/{certificateId}/retire` stops tracking a holder who has left. History is kept and readable, the list is active-only by default (`status=all` for audit), and superseded/retired records never warn again
- Document upload slots (Day 3): declare file name, type, exact size and optional SHA-256, get a 15-minute presigned PUT into a private S3 bucket (all public-access blocks on, TLS-only policy, server-generated keys), upload straight to S3, then verify — the landed object is headed and held to the declaration before the paper counts as on file; mismatches are rejected with every reason listed and the bytes deleted, a rejected replacement never erases good paper already on file, and slot creation is idempotent with a caller key
- Scheduled daily warning check (Day 4): a second Lambda on an EventBridge schedule publishes only newly action-required and newly expired certificates to SNS — each record warns at most twice in its life via send-once DynamoDB claims, quiet days send nothing, a failed publish releases its claims for tomorrow's retry, and "today" is the Sydney date, not the UTC schedule date. CloudWatch alarms (API 5xx, both functions' errors) publish to a separate alarm topic
- Least-privilege function policies (own table only, no Scan; Update/Delete added Day 2 for the transactional lifecycle writes, deletes restricted to duplicate guards by the code; S3 scoped to the `certificates/` prefix of its own bucket, no ListBucket; the warning function gets Query/claim/release plus publish to its own topic and never holds the shared secret or bucket name), shared-secret header auth as a `NoEcho` parameter, API throttling, 14-day access logs with no request body
- No dependencies: the AWS SDK v3 bundled with the Lambda runtime is required lazily, so tests run offline with `node --test` (84 tests)

**AWS Services Used**:

- API Gateway (HTTP API)
- AWS Lambda (Compute)
- Amazon DynamoDB (Certificate records, duplicate guards, upload slots, warning claims)
- Amazon S3 (Private certificate documents bucket, presigned uploads)
- Amazon SNS (Daily warning topic, separate alarm topic)
- Amazon EventBridge (Daily warning-check schedule)
- Amazon CloudWatch (API 5xx and function-error alarms)

[📖 View Project Details](./06%20-%20CertificateExpiryApi/README.md)

---

## 🚀 Getting Started

Each project contains its own detailed README with specific setup instructions. Generally, you'll need:

### Prerequisites

- AWS Account with appropriate permissions
- AWS CLI installed and configured
- Node.js (version specified in each project)
- Serverless Framework (`npm install -g serverless`)

### General Setup Steps

1. Navigate to the desired project directory
2. Install dependencies: `npm install`
3. Configure AWS credentials: `aws configure`
4. Deploy: `npm run deploy` or `serverless deploy`

## 🛠️ AWS Services Covered

This collection demonstrates the following AWS services:

| Service | Purpose | Projects |
|---------|---------|----------|
| AWS Lambda | Serverless compute | All projects |
| Amazon DynamoDB | NoSQL database | 00 - Async User Register API, 03 - Order Webhook API, 04 - Invoice Inbox API, 05 - Strata Maintenance API, 06 - Certificate Expiry API |
| Amazon SNS | Pub/Sub messaging | 00 - Async User Register API, 05 - Strata Maintenance API |
| Amazon SQS | Message queuing | 00 - Async User Register API, 03 - Order Webhook API |
| API Gateway | HTTP/WebSocket APIs | All projects |
| Amazon S3 | Object storage | 01 - Social Post App, 04 - Invoice Inbox API, 05 - Strata Maintenance API, 06 - Certificate Expiry API |

## 🎓 Learning Outcomes

By exploring these projects, you'll learn about:

- **Serverless Architecture Patterns**: Event-driven design, microservices
- **AWS Service Integration**: How different AWS services work together
- **Deployment Automation**: Using Serverless Framework for infrastructure as code
- **API Design**: RESTful APIs and WebSocket implementations
- **Security Best Practices**: Authentication, validation, and security headers
- **Monitoring & Logging**: CloudWatch integration and application logging
- **Testing Strategies**: Unit and integration testing for serverless applications

## 📈 Future Projects

This collection will continue to grow with additional AWS deployment examples, including:

- Container-based deployments (ECS, Fargate)
- Machine Learning applications (SageMaker)
- Data processing pipelines (Kinesis, EMR)
- CDN and static hosting (CloudFront, S3)
- Advanced security implementations (Cognito, IAM)
- Multi-region deployments
- CI/CD pipelines (CodePipeline, CodeBuild)

## 🤝 Contributing

Feel free to contribute additional AWS deployment examples or improvements to existing projects. Each project should include:

- Clear documentation
- Deployment instructions
- Test examples
- Cost estimation
- Security considerations

## 📄 License

This project collection is provided for educational and demonstration purposes.

---

**Note**: Remember to clean up AWS resources after testing to avoid unnecessary charges. Each project includes cleanup instructions in its respective README.
