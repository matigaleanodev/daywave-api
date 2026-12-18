# daywave-api

[![CI](https://img.shields.io/github/actions/workflow/status/matigaleanodev/daywave-api/ci.yml?style=flat-square&label=CI)](https://github.com/matigaleanodev/daywave-api/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-1.4.3-blue?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript&logoColor=white)
![AWS Lambda](https://img.shields.io/badge/AWS-Lambda-FF9900?style=flat-square&logo=awslambda&logoColor=white)
![AWS CDK](https://img.shields.io/badge/AWS_CDK-2-FF9900?style=flat-square&logo=amazonwebservices&logoColor=white)
![DynamoDB](https://img.shields.io/badge/DynamoDB-4053D6?style=flat-square&logo=amazondynamodb&logoColor=white)

Serverless backend for [Daywave](https://daywave.matiasgaleano.dev): a read-only public API that publishes one song per day, the same for every visitor, plus the scheduled jobs and protected editorial operation behind it. The web app lives in [daywave](https://github.com/matigaleanodev/daywave).

[Español](README.es.md) · [Changelog](CHANGELOG.md)

## Stack

TypeScript (strict, ESM), Node.js 24, AWS CDK v2, Lambda (ARM64), API Gateway HTTP API, DynamoDB, EventBridge Scheduler and Middy.

## Architecture

```
Client ──► API Gateway (HTTP API) ──► api Lambda ──► DynamoDB
EventBridge Scheduler ──► generate-daily-track Lambda ──► DynamoDB
EventBridge Scheduler ──► sync-playlist Lambda ──► Spotify playlist
Operator (SigV4) ──► admin HTTP API (IAM) ──► admin Lambda ──► DynamoDB
EventBridge Scheduler ──► editorial Lambda (hourly tick) ──► DynamoDB, SNS alerts
```

A date becomes public at 00:00 in the requested time zone, never earlier. The public API is read-only; editorial operations go through a separate IAM-protected API. Source layout is described in `AGENTS.md`.

## Getting started

Requires Node.js 24 (see `.nvmrc`) and npm.

```bash
npm ci
npm run invoke -- GET /api/tracks/today   # real handler, fictional data, no AWS
npm run check                             # lint, format, types, tests, build and synth
```

## Documentation

- [API reference](docs/api.md): routes, errors and configuration.
- [Editorial model](docs/editorial.md), [music catalog](docs/catalog.md) and [X posts](docs/x-posts.md).
- [Testing](TESTING.md) and [deployment](DEPLOYMENT.md).
- [Changelog](CHANGELOG.md).

## License

No license file is published in this repository.
