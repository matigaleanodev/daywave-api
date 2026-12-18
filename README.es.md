# daywave-api

[![CI](https://img.shields.io/github/actions/workflow/status/matigaleanodev/daywave-api/ci.yml?style=flat-square&label=CI)](https://github.com/matigaleanodev/daywave-api/actions/workflows/ci.yml)
![Versión](https://img.shields.io/badge/versi%C3%B3n-1.4.3-blue?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript&logoColor=white)
![AWS Lambda](https://img.shields.io/badge/AWS-Lambda-FF9900?style=flat-square&logo=awslambda&logoColor=white)
![AWS CDK](https://img.shields.io/badge/AWS_CDK-2-FF9900?style=flat-square&logo=amazonwebservices&logoColor=white)
![DynamoDB](https://img.shields.io/badge/DynamoDB-4053D6?style=flat-square&logo=amazondynamodb&logoColor=white)

Backend serverless de [Daywave](https://daywave.matiasgaleano.dev): una API pública de solo lectura que publica una canción por día, la misma para todos, junto con los procesos programados y la operación editorial protegida que la sostienen. La aplicación web está en [daywave](https://github.com/matigaleanodev/daywave).

[English](README.md) · [Registro de cambios](CHANGELOG.es.md)

## Stack

TypeScript (estricto, ESM), Node.js 24, AWS CDK v2, Lambda (ARM64), API Gateway HTTP API, DynamoDB, EventBridge Scheduler y Middy.

## Arquitectura

```
Client ──► API Gateway (HTTP API) ──► api Lambda ──► DynamoDB
EventBridge Scheduler ──► generate-daily-track Lambda ──► DynamoDB
EventBridge Scheduler ──► sync-playlist Lambda ──► Spotify playlist
Operator (SigV4) ──► admin HTTP API (IAM) ──► admin Lambda ──► DynamoDB
EventBridge Scheduler ──► editorial Lambda (hourly tick) ──► DynamoDB, SNS alerts
```

Una fecha se vuelve pública a las 00:00 de la zona horaria solicitada, nunca antes. La API pública es de solo lectura; la operación editorial usa una API aparte protegida con IAM. La estructura del código está en `AGENTS.md`.

## Primeros pasos

Requiere Node.js 24 (ver `.nvmrc`) y npm.

```bash
npm ci
npm run invoke -- GET /api/tracks/today   # handler real, datos ficticios, sin AWS
npm run check                             # lint, formato, tipos, tests, build y synth
```

## Documentación

- [Referencia de la API](docs/api.es.md): rutas, errores y configuración.
- [Modelo editorial](docs/editorial.es.md), [catálogo musical](docs/catalog.es.md) y [publicaciones en X](docs/x-posts.es.md).
- [Pruebas](TESTING.es.md) y [despliegue](DEPLOYMENT.es.md).
- [Registro de cambios](CHANGELOG.es.md).

## Licencia

Este repositorio no publica un archivo de licencia.
