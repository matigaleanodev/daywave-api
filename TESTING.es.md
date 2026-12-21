# Pruebas

[English](TESTING.md)

## Tests unitarios

```bash
npm test
```

Vitest ejecuta todo lo que está en `test/` con repositorios en memoria y dobles de prueba para DynamoDB, Spotify, el modelo de IA del curador y Parameter Store. No necesita Docker ni red, y es la suite que corre `npm run check`. Los archivos de `test-integration/` nunca se incluyen.

## Pruebas de integración (DynamoDB Local)

```bash
npm run test:integration
```

Ejecuta el código real del repositorio, con los clientes reales del SDK de AWS, contra DynamoDB Local en un contenedor, y lo elimina al terminar. Es independiente de `npm test` y de `npm run check`.

Requisitos:

- Docker Desktop o Docker Engine. El runner detecta `docker` o `docker.exe` en el `PATH`; `DOCKER_BIN` sirve para un binario en otra ruta (por ejemplo `DOCKER_BIN=/ruta/docker.exe` en WSL sin integración con Docker).
- Solo se aceptan daemons Docker locales (`unix://` o `npipe://`); los daemons `tcp` y `ssh` se rechazan.
- `DYNAMODB_LOCAL_ENDPOINT` (opcional) para usar una instancia ya levantada. Solo se aceptan endpoints loopback.

Si el runner muere abruptamente, los contenedores restantes se identifican con `docker ps --filter label=daywave-api.integration=true`.

DynamoDB Local no equivale al servicio administrado: no reproduce throttling, latencia, límites de capacidad, IAM ni todos los comportamientos del servicio. Pasar aquí no reemplaza las verificaciones de [DEPLOYMENT.es.md](DEPLOYMENT.es.md). No se usa ninguna cuenta ni credencial de AWS.

Las pruebas de X en DynamoDB Local usan tablas temporales y un cliente de X simulado. Cubren reserva concurrente, persistencia del ID, recuperación tras una respuesta perdida o un fallo de escritura y reanudación después de corregir un bloqueo editorial. La suite unitaria verifica el horario, el contrato público y la firma OAuth 1.0a.

## Riesgos que persisten

Los tests unitarios no garantizan el comportamiento de los servicios externos: Spotify (resultados de búsqueda, cuotas, límites, expiración de tokens, escrituras ambiguas) y AWS (límites de Lambda, DynamoDB, IAM, Scheduler). Las alarmas están en [DEPLOYMENT.es.md](DEPLOYMENT.es.md#alarmas).
