# Testing

[Español](TESTING.es.md)

## Unit tests

```bash
npm test
```

Vitest runs everything under `test/` with in-memory repositories and test doubles for DynamoDB, Spotify, the curator's AI model and Parameter Store. It needs neither Docker nor network access, and it is the suite `npm run check` runs. Files under `test-integration/` are never included.

## Integration tests (DynamoDB Local)

```bash
npm run test:integration
```

Runs the real repository code, with the real AWS SDK clients, against DynamoDB Local in a container, and removes the container afterwards. It is separate from `npm test` and `npm run check`.

Requirements:

- Docker Desktop or Docker Engine. The runner detects `docker` or `docker.exe` on `PATH`; set `DOCKER_BIN` for a binary elsewhere (for example `DOCKER_BIN=/path/to/docker.exe` in WSL without Docker integration).
- Only local Docker daemons are accepted (`unix://` or `npipe://`); `tcp` and `ssh` daemons are rejected.
- Optional `DYNAMODB_LOCAL_ENDPOINT` to use an already running instance. Only loopback endpoints are accepted.

If the runner dies abruptly, leftover containers can be found with `docker ps --filter label=daywave-api.integration=true`.

DynamoDB Local is not the managed service: it does not reproduce throttling, latency, capacity limits, IAM or every service behavior. Passing here does not replace the checks in [DEPLOYMENT.md](DEPLOYMENT.md). No AWS account or credentials are used.

The X tests use temporary DynamoDB Local tables and a simulated X client. They cover concurrent reservation, post ID persistence, recovery after a lost response or write failure, and retry after an editorial correction. The unit suite checks the schedule, public contract, and OAuth 1.0a signature.

## Remaining risks

Unit tests cannot guarantee the behavior of the external services: Spotify (search results, quotas, rate limits, token expiry, ambiguous write outcomes) and AWS (Lambda limits, DynamoDB, IAM, Scheduler). Alarms are listed in [DEPLOYMENT.md](DEPLOYMENT.md#alarms).
