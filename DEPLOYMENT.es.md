# Despliegue

El merge a `main` inicia el despliegue habitual. La variable de repositorio `DAYWAVE_PAUSE_API_DEPLOY=true` permite integrar cambios de workflows con validación, sin ejecutar los jobs de aplicación ni publicar una release. Cualquier reanudación o despacho se autoriza por separado. El repositorio no requiere CDK bootstrap.

## Modelo

- Cuenta `650387442642`, región `us-east-1` (fijas en `infra/delivery.ts`).
- Dos stacks: **`tracks365-foundation`** (bucket de assets y roles) y **`tracks365-api`** (la aplicación).
- El stack de la API **no crea ni modifica IAM**: importa los roles que crea la fundación. Los assets van al bucket de la fundación (`CliCredentialsStackSynthesizer`).
- Cada rol lleva la boundary de su grupo: `tracks365-runtime-ceiling` (aplicación), `tracks365-distribution-ceiling` (distribución en redes), `tracks365-delivery-ceiling` (pipeline y secretos) y `tracks365-deploy-ceiling` (CloudFormation de la API). Cada una reúne los permisos de su grupo y la administra un administrador.
- Autenticación con OIDC de GitHub y subject inmutable (owner e id de repositorio). Sin claves de larga duración y sin variables de GitHub.

| Rol                                                                                                                        | Lo asume                                             | Para qué                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `tracks365-foundation`                                                                                                     | workflow `foundation` (entorno `foundation`)         | Gestiona el change set de la fundación                                                     |
| `tracks365-foundation-cloudformation`                                                                                      | CloudFormation                                       | Crea los roles (solo con la boundary) y el bucket                                          |
| `tracks365-prepare`                                                                                                        | job `plan` (entorno `plan`)                          | Sube assets y crea el change set                                                           |
| `tracks365-execute`                                                                                                        | job `deploy` (entorno `production`)                  | Ejecuta el change set revisado                                                             |
| `tracks365-cloudformation`                                                                                                 | CloudFormation                                       | Crea los recursos de la API                                                                |
| `tracks365-secrets`                                                                                                        | workflow `sync-secrets` (entorno `secrets`)          | Escribe los parámetros de Spotify, X, Meta y Threads                                       |
| `tracks365-http`, `tracks365-playlist`, `tracks365-xpost`, `tracks365-admin`, `tracks365-editorial`, `tracks365-scheduler` | Lambda / Scheduler                                   | Runtime, con permisos mínimos                                                              |
| `tracks365-generate`                                                                                                       | -                                                    | Generador legado retirado: ninguna función lo usa; se conserva hasta su retiro (ver abajo) |
| `tracks365-social`                                                                                                         | Lambda                                               | Distribución en Instagram, Threads y Facebook                                              |
| `tracks365-editorial-loader`                                                                                               | workflow `editorial-load` (entorno `editorial-load`) | Carga editorial, tick y avisos                                                             |
| `tracks365-spotify-purge`                                                                                                  | workflow `editorial-load` (entorno `editorial-load`) | Limpieza de datos de Spotify; temporal (ver "Limpieza de datos de Spotify")                |

## Prerrequisitos (una vez, con permisos de administración)

Los documentos están generados en `deploy/admin/` (`npm run admin:policies` los regenera; un test verifica que estén al día).

1. Provider OIDC `token.actions.githubusercontent.com` en la cuenta (ya existe si otro repo lo usa).
2. Políticas gestionadas de los cuatro grupos:

   ```bash
   for group in runtime distribution delivery deploy; do
     aws --profile PERFIL_ADMIN --region us-east-1 iam create-policy --policy-name tracks365-$group-ceiling \
       --policy-document file://deploy/admin/tracks365-$group-ceiling.policy.json
   done
   ```

3. Rol de CloudFormation de la fundación:

   ```bash
   aws --profile PERFIL_ADMIN --region us-east-1 iam create-role --role-name tracks365-foundation-cloudformation \
     --assume-role-policy-document file://deploy/admin/tracks365-foundation-cloudformation.trust.json
   aws --profile PERFIL_ADMIN --region us-east-1 iam put-role-policy --role-name tracks365-foundation-cloudformation --policy-name project \
     --policy-document file://deploy/admin/tracks365-foundation-cloudformation.policy.json
   ```

4. Rol del pipeline de la fundación:

   ```bash
   aws --profile PERFIL_ADMIN --region us-east-1 iam create-role --role-name tracks365-foundation \
     --assume-role-policy-document file://deploy/admin/tracks365-foundation.trust.json
   aws --profile PERFIL_ADMIN --region us-east-1 iam put-role-policy --role-name tracks365-foundation --policy-name project \
     --policy-document file://deploy/admin/tracks365-foundation.policy.json
   ```

5. Entornos de GitHub (Settings → Environments), todos limitados a la rama `main`:
   - `foundation`: revisores requeridos (cambia roles IAM).
   - `plan`: sin revisores.
   - `production`: sin revisores. Integrar el release en `main` es la autorización.
   - `secrets`: sin revisores (su único workflow es manual). Lo crea `scripts/setup-github-secrets.sh`.

Cuando cambian los permisos de un grupo, el administrador publica una nueva versión de su boundary antes de actualizar la fundación. Usá `iam create-policy-version --set-as-default` con el ARN y el documento del grupo afectado. Si cambia la lista de roles, actualizá también la política `project` del rol de CloudFormation de la fundación a partir del documento regenerado.

Cada política gestionada admite hasta cinco versiones y 6144 caracteres sin espacios. El generador compacta las boundaries sin modificar sus permisos y un test verifica la cuota. Conservá la versión necesaria para rollback.

En cada comando, reemplazá `PERFIL_ADMIN` por un perfil local de AWS CLI con los permisos de administración necesarios. Antes de cada mutación, verificá la identidad y comprobá la cuenta y la región de destino:

```bash
aws sts get-caller-identity --profile PERFIL_ADMIN --region us-east-1
```

La cuenta debe ser `650387442642` y la región `us-east-1`; si no coinciden, no continuar.

## Primer despliegue

Los workflows solo corren desde `main`, así que primero hace falta un release (`release/x.x.x` → `main`).

1. Ejecutar el workflow **foundation** y aprobar el entorno `foundation`. Crea el bucket y los roles. Sigue siendo manual: cambia roles de entrega.
2. Integrar el release en `main` dispara **build and deploy**. El job `validate` revisa el commit; el job `plan` empaqueta, sube los assets y crea el change set (queda resumido en la página del run); el job `deploy` ejecuta ese mismo change set sin otra aprobación; después `release.yml` publica el tag y la release de GitHub `v<versión de package.json>`, con las notas de `CHANGELOG.md`, si todavía no existen. Por último `sync-dev.yml` abre el pull request de `main` hacia `dev`. **build and deploy** también puede ejecutarse a mano desde `main`, con la misma configuración y sin inputs.

El job `plan` se detiene si el change set toca IAM o elimina o reemplaza la tabla.

### Cambios de roles antes de un release

El stack de la API importa sus roles, así que un release cuyo código necesita un rol o permisos nuevos tiene que encontrarlos ya creados. Los workflows solo corren desde `main`, que todavía tiene el release anterior, así que un administrador actualiza la fundación **antes** de integrar ese release, desde la rama del release, con el mismo template y las mismas comprobaciones que el workflow (después de publicar las boundaries y la política regeneradas, ver Prerrequisitos):

```bash
npm ci && npm run synth:foundation
jq -c . cdk.foundation.out/Tracks365Foundation.template.json > foundation-template.json  # límite de 51200 bytes
P="--profile PERFIL_ADMIN --region us-east-1"; S=tracks365-foundation; C=admin-$(date +%Y%m%d%H%M%S)
aws $P cloudformation create-change-set --stack-name $S --change-set-name $C --change-set-type UPDATE \
  --template-body file://foundation-template.json \
  --role-arn arn:aws:iam::650387442642:role/tracks365-foundation-cloudformation --capabilities CAPABILITY_NAMED_IAM
aws $P cloudformation wait change-set-create-complete --stack-name $S --change-set-name $C
aws $P cloudformation describe-change-set --stack-name $S --change-set-name $C \
  --query 'Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]' --output table
# Continuar solo si todos los cambios son AWS::IAM::Role o recursos S3, Add o Modify, sin reemplazo.
aws $P cloudformation execute-change-set --stack-name $S --change-set-name $C
aws $P cloudformation wait stack-update-complete --stack-name $S
```

Con el release ya en `main`, el workflow **foundation** no encontraría nada que cambiar; solo hace falta para el próximo cambio de roles que pase por `main`.

Las rutas de reproducción de la API pública (`/spotify`) y las de tapa (`/cover-art`, que solo leen `WORK`) requieren que el rol `tracks365-http` tenga `ssm:GetParameters` sobre las credenciales de la app de Spotify y `dynamodb:GetItem` sobre `WORK`, `CATART` y `LINK`, y que la boundary `runtime` los permita. Si la fundación desplegada no los tiene, publicá la boundary `runtime` regenerada y aplicá la fundación con este procedimiento **antes** de desplegar la API. Sin esos permisos, esas rutas fallan y el resto de la API sigue igual.

Cuando un release posterior cambia las boundaries o la política de CloudFormation de la fundación y el despliegue de la API está pausado, integrá primero el release y ejecutá **foundation** desde `main` en este orden: `update-iam` (una versión nueva de cada boundary cuyo documento cambió, más la política vigente; se detiene si una boundary no tiene cupo de versiones), `plan`, revisar el change set y `apply`. Reanudá el despliegue de la API solo después.

### Migración desde una única boundary

1. Guardá el template en uso de `tracks365-foundation`, la política `project` de su rol de CloudFormation y la versión activa de `tracks365-ceiling`. Creá las dos boundaries nuevas sin tocar la anterior.
2. Aplicá `deploy/admin/tracks365-foundation-cloudformation-transition.policy.json` como política `project` del rol de CloudFormation de la fundación. Durante la transición, el rol puede restaurar la boundary anterior únicamente a los roles preexistentes. Los roles nuevos requieren la boundary correspondiente desde su creación.
3. Revisá y ejecutá el change set de la fundación. Los roles existentes deben actualizarse sin reemplazo y conservar sus nombres y relaciones de confianza. Verificá que el stack termine correctamente y que cada rol tenga el ARN de boundary de su grupo.
4. Aplicá `deploy/admin/tracks365-foundation-cloudformation.policy.json` como política `project` para cerrar la transición. Conservá la boundary anterior disponible para recuperación mientras dure la ventana de rollback. Recién entonces integrá el release de la API.

### Migración a cuatro boundaries

Solo mediante GitHub Actions en `main`, con revisores en `foundation`. La variable de ese entorno `FOUNDATION_IAM_ROLE_ARN` debe apuntar a un rol OIDC delegado desde el pipeline central de IAM. Los documentos `tracks365-iam-migration.{trust,policy}.json` definen su alcance. El rol normal de fundación no administra boundaries.

1. `foundation / backup-iam` conserva la plantilla previa, la política del rol de servicio de CloudFormation la confianza del rol de pipeline y las versiones activas de `runtime` y `delivery`.
2. `foundation / prepare-iam` crea `distribution` y `deploy`, actualiza `runtime` y aplica la política de transición. También actualiza en el mismo rol la confianza OIDC del pipeline de fundación. `delivery` conserva todavía los permisos de CloudFormation.
3. `foundation / plan` genera un change set. Revisar los recursos y pasar el ARN exacto a `foundation / apply` desde el mismo SHA. El workflow rechaza eliminaciones, reemplazos confirmados o condicionales, cambios fuera de IAM/S3 y diferencias con la plantilla sintetizada.
4. `foundation / finalize-iam` comprueba que todos los roles usan la boundary esperada, publica la versión reducida de `delivery` y aplica la política definitiva.

Para revertir después de finalizar, conservar el respaldo de la etapa 1. Restaurar primero la versión anterior de `delivery` y la política de transición desde el pipeline IAM autorizado. CloudFormation puede entonces devolver el rol de la API a su boundary anterior sin cambiar su identidad. Mantener las boundaries nuevas hasta que no queden roles que las usen.

### Renombrar el repositorio

El subject de OIDC incluye el nombre del repositorio (`repo:<owner>@<id del owner>/<nombre>@<id del repositorio>:environment:<entorno>`; `gh api repos/<owner>/<nombre>/actions/oidc/customization/sub` muestra el prefijo vigente), así que un renombramiento invalida todas las trust policies hasta actualizarlas. El workflow `foundation` no puede corregirlo: asume `tracks365-foundation`, cuya trust policy es uno de los cambios. Orden, con permisos de administrador y antes de integrar cualquier release que despliegue:

1. Actualizar `GITHUB_REPOSITORY` en `infra/delivery.ts` y ejecutar `npm run admin:policies`.
2. Aplicar la nueva trust al rol manual: `aws --profile PERFIL_ADMIN iam update-assume-role-policy --role-name tracks365-foundation --policy-document file://deploy/admin/tracks365-foundation.trust.json`.
3. Actualizar los roles del stack (`prepare`, `execute`, `secrets`) con el change set manual de arriba.
4. Verificar sin desplegar: `aws --profile PERFIL_LECTURA iam get-role --role-name <rol> --query Role.AssumeRolePolicyDocument` debe mostrar el subject vigente en `tracks365-foundation`, `tracks365-prepare`, `tracks365-execute` y `tracks365-secrets`. Con el código ya en `main`, ejecutar el workflow `foundation` asume su rol y no encuentra cambios.

### Retiro del generador legado

El stack de la API ya no declara el generador legado: la Lambda `tracks365-api-generate`, su grupo de logs, la alarma `tracks365-api-generate-errors` y el Scheduler `tracks365-daily-track`. Ningún código lee ya los parámetros de OpenAI. La fundación conserva el rol `tracks365-generate` y los permisos que borran esos recursos, porque la fundación solo admite `Add` y `Modify`. Nada de esto se ejecuta como parte de un cambio de código. Orden:

1. Antes del release, confirmá en solo lectura que la tabla tiene `CONFIG/editorial-model` y que `tracks365-daily-track` está `DISABLED`.
2. Desplegá el release de la API como siempre. CloudFormation borra los cuatro recursos con los permisos actuales de `tracks365-cloudformation` (prefijos de funciones, grupos de logs y alarmas, y `scheduler:DeleteSchedule` sobre `tracks365-daily-track`). Los logs del generador se borran con su grupo. El retiro en sí no requiere actualizar la fundación ni las boundaries (el mismo release sí la requiere por los permisos de reproducción del rol `tracks365-http` y por el rol de limpieza `tracks365-spotify-purge`; ver más abajo). Después, comprobá que solo quedan los cuatro Schedulers esperados y que `tracks365-api-generate` ya no existe.
3. En un cambio de fundación posterior, pasada la ventana de rollback de ese release (una versión anterior de la API necesita el rol), quitá `generate` de `infra/delivery.ts` (`BOUNDARY_ROLES`, `rolePolicies`, `roleTrust`, `LEGACY_BOUNDARY_ROLES`, `iam:PassRole` y el `lambda:InvokeFunction` del rol `scheduler`), `RETIRED_DAILY_SCHEDULE_NAME` de la política de `tracks365-cloudformation` y las entradas de OpenAI de `SSM_PARAMETERS`, y corré `npm run admin:policies`. El change set elimina `generateRole` (`AWS::IAM::Role`). El workflow `foundation` rechaza eliminaciones, así que lo aplica un administrador con el procedimiento manual de "Cambios de roles antes de un release", verificando que ese sea el único `Remove`. Aplicalo mientras el rol de CloudFormation de la fundación conserva la política `project` actual (necesita `iam:DeleteRole` sobre ese rol). Después, publicá la política `project` regenerada y las boundaries `runtime` y `deploy` reducidas.
4. `/tracks365/selection/criteria-weights` puede borrarse de Parameter Store a criterio de Mati; `/tracks365/openai/*` lo usa el curador autónomo y debe quedar.

## Configuración de la aplicación

La configuración del despliegue está versionada en [`deploy/production.json`](deploy/production.json):

```json
{
  "corsAllowedOrigins": ["https://daywave.club", "https://daywave.matiasgaleano.dev"],
  "playlistScheduleEnabled": false,
  "xPostScheduleEnabled": false,
  "editorialScheduleEnabled": false,
  "socialScheduleEnabled": false,
  "socialChannels": []
}
```

- `playlistScheduleEnabled`: sincronización de la playlist anual (12:30 UTC).
- `xPostScheduleEnabled`: publicación diaria en X (12:00 UTC).
- `editorialScheduleEnabled`: tick editorial cada hora (`cron(0 * * * ? *)`).
- `socialScheduleEnabled`: distribución en Instagram, Threads y Facebook cada 15 minutos (`cron(0/15 * * * ? *)`).
- `socialChannels`: canales que la Lambda social puede usar (`instagram`, `threads`, `facebook`). Vacío = ninguno. X no se habilita por acá.

En el archivo están **habilitados** el tick editorial, la sincronización de la playlist y la distribución en Meta (Instagram, Threads y Facebook); el Scheduler de X sigue deshabilitado (manual). Cambiar su estado, o la lista de CORS, es un cambio revisado a ese archivo que llega a producción con el siguiente release; un despliegue de código nunca los cambia por sí solo. El workflow se los pasa a CDK como contexto e ignora `PLAYLIST_SCHEDULE_ENABLED`, `PLAYLIST_SYNC_TIME_UTC`, `X_POST_SCHEDULE_ENABLED`, `EDITORIAL_SCHEDULE_ENABLED`, `SOCIAL_SCHEDULE_ENABLED` y `SOCIAL_CHANNELS` heredadas. El job `plan` sintetiza una sola vez y falla, antes de crear el change set, si el estado sintetizado difiere del archivo; luego prepara el change set con ese mismo ensamblado verificado. El resumen del run lista cada schedule con su estado y hora UTC. Habilitá cada uno recién cuando existan sus credenciales y se haya verificado una ejecución manual. La hora de la playlist debe ser 12:00 UTC o posterior.

### Credenciales (Parameter Store)

Parameter Store es la fuente operativa que lee el backend: parámetros `SecureString` bajo `/tracks365`, cifrados con la clave por defecto `aws/ssm` (no hacen falta permisos de KMS extra). No se versionan y nunca llegan al frontend. Cada rol de Lambda lee solo lo que necesita:

| Parámetro                                      | Contenido                                              | Lo leen                   | Lo escriben              |
| ---------------------------------------------- | ------------------------------------------------------ | ------------------------- | ------------------------ |
| `/tracks365/spotify/client-id`                 | Client id de la app de Spotify                         | playlist, http, editorial | `sync-secrets`           |
| `/tracks365/spotify/client-secret`             | Client secret de la app de Spotify                     | playlist, http, editorial | `sync-secrets`           |
| `/tracks365/spotify/refresh-token`             | Refresh token de la cuenta dueña                       | playlist                  | `sync-secrets`, playlist |
| `/tracks365/spotify/refresh-token-seed-sha256` | SHA-256 del último refresh token sembrado desde GitHub | -                         | `sync-secrets`           |
| `/tracks365/x/consumer-key`                    | Consumer Key de X                                      | xpost                     | `sync-secrets`           |
| `/tracks365/x/consumer-secret`                 | Consumer Secret de X                                   | xpost                     | `sync-secrets`           |
| `/tracks365/x/access-token`                    | Access Token de @daywave365                            | xpost                     | `sync-secrets`           |
| `/tracks365/x/access-token-secret`             | Access Token Secret de @daywave365                     | xpost                     | `sync-secrets`           |
| `/tracks365/meta/app-secret`                   | Secreto de la app de Meta                              | social                    | `sync-secrets`           |
| `/tracks365/meta/page-id`                      | Id de la página de Facebook                            | social                    | `sync-secrets`           |
| `/tracks365/meta/page-access-token`            | Token de página (Facebook e Instagram)                 | social                    | `sync-secrets`           |
| `/tracks365/meta/instagram-user-id`            | Id de la cuenta profesional de Instagram               | social                    | `sync-secrets`           |
| `/tracks365/threads/user-id`                   | Id de usuario de Threads                               | social                    | `sync-secrets`           |
| `/tracks365/threads/access-token`              | Token de larga duración de Threads                     | social                    | `sync-secrets`, social   |
| `/tracks365/threads/access-token-seed-sha256`  | SHA-256 del último token de Threads sembrado           | -                         | `sync-secrets`           |

#### Credenciales de Spotify: GitHub Secrets → Parameter Store

La fuente de las credenciales de Spotify es el entorno `secrets` del repositorio de GitHub, con tres secretos: `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` y `SPOTIFY_REFRESH_TOKEN`. El workflow manual **sync-secrets** (sin inputs, solo desde `main`) asume `tracks365-secrets` por OIDC y los copia a Parameter Store. Para Spotify, ese rol lee y escribe los cuatro parámetros indicados y lee solo el historial del refresh token.

- Valida que estén los tres secretos y que no estén vacíos antes de escribir nada; nunca escribe un valor vacío.
- Es idempotente: escribe solo lo que difiere e imprime solo nombres de parámetros y acciones (`created`, `updated`, `unchanged`, `kept-rotated`).
- Spotify puede devolver un refresh token nuevo cuando la Lambda de la playlist renueva el access token; la Lambda lo guarda en Parameter Store. El parámetro de huella guarda el SHA-256 del último valor sembrado desde GitHub: mientras `SPOTIFY_REFRESH_TOKEN` no cambie, una sincronización posterior conserva el token rotado (`kept-rotated`) en vez de restaurar el viejo. Un valor nuevo en GitHub (una autorización nueva) se siembra y lo reemplaza; un valor que Parameter Store ya tuvo en una versión anterior (su historial) nunca se restaura. A su vez, la Lambda no guarda una rotación si el parámetro ya no tiene el token del que partió (una instancia caliente después de una sincronización o de una autorización nueva).
- Parameter Store no admite escrituras condicionales: no correr **sync-secrets** mientras el Scheduler de la playlist pueda estar corriendo.
- Los despliegues de código no dependen de este workflow. Se corre en la carga inicial y después de cada rotación.

Carga inicial o rotación, desde WSL en la raíz del repositorio (requiere `gh` autenticado con permisos de administración del repositorio, Node 24 y `npm ci`):

```bash
bash scripts/setup-github-secrets.sh
```

El script pide los valores sin eco y los pasa a `gh secret set` por stdin, así que nada queda en el historial. Crea el entorno `secrets` limitado a `main`, puede quitar los revisores de `production` (solo después de comprobar que `main` exige pull request y de limitar `plan` y `production` a `main`), ejecuta la autorización de Spotify para obtener el refresh token (o acepta uno existente) y también puede sembrar Parameter Store en el momento con `AWS_PROFILE=architect`. Después:

```bash
gh workflow run sync-secrets.yml --repo matigaleanodev/daywave-api --ref main
```

Ningún código lee ya los parámetros de OpenAI (ver "Retiro del generador legado").

#### Credenciales de X

Cargá los cuatro secretos de OAuth 1.0a con [el procedimiento de publicaciones en X](docs/x-posts.es.md#operación). El workflow verifica `GET /2/users/me` antes de sincronizar. Usá la comprobación de identidad del operador después de sincronizar y antes de autorizar publicaciones reales.

#### Credenciales de Meta y Threads

En el entorno `secrets` de GitHub, usar la variable `META_APP_ID` y los secrets `META_APP_SECRET`, `META_PAGE_ID`, `META_PAGE_ACCESS_TOKEN`, `META_INSTAGRAM_USER_ID`, `THREADS_USER_ID` y `THREADS_ACCESS_TOKEN`. Ejecutar manualmente **sync-secrets** desde `main` con `scope=meta-threads` para escribir exclusivamente esos grupos bajo `/tracks365` en `us-east-1`. El App ID es `String`; el resto, incluida la huella de la siembra, es `SecureString`. La opción `spotify-x` mantiene el flujo anterior.

Con `replace_threads_authorization=false`, un token de Threads diferente que ya está guardado se conserva aunque falte la huella o el historial. Si existe una autorización nueva, usar `replace_threads_authorization=true` solo con aprobación específica y con la Lambda social sin ejecuciones activas. El historial y la huella permiten rechazar una siembra conocida anterior en esa ruta. Parameter Store no ofrece escritura condicional.

**Ensayo**. Desde `main`, `foundation / check-social` comprueba los tres canales con permisos de solo lectura. Para una publicación aprobada, guardar el JSON visible de la muestra en el secret temporal `SOCIAL_PREVIEW_SAMPLE_JSON` del entorno `foundation` (campos `title`, `artist`, `album`, `releaseYear`, `note` en inglés y `romanized` opcional). Ejecutar `publish-social` con formato, ID de prueba y un canal explícito, y después `reconcile-social` con el mismo ID y canal. El operador limita las escrituras a `DISTPRE` y `social/pre_*` en el bucket privado de producción. La Lambda social sigue escribiendo exclusivamente en `DIST`. El ensayo funciona después de aprovisionar la fundación, sin desplegar la API ni habilitar Schedulers. Cuando Meta o Threads rechaza una publicación, el registro `DIST` o `DISTPRE` conserva el estado HTTP y un `diagnostic` sanitizado (`code`, `subcode`, `type`, `message` acotado, operación y `fbtraceId` de Meta), nunca tokens, URLs firmadas ni IDs largos. Se consulta con `node scripts/social.ts status [--prelaunch] [--channel <canal>]` o con `foundation / status-social` (solo registros de ensayo, con ID y canal opcionales); `publish-social`, `reconcile-social` y `check-social` también lo muestran en su resumen, incluso cuando fallan. `check-social` valida además, para Facebook, que el token sea de tipo `PAGE` (uno `USER` devuelve `ok=false` con su explicación), su validez y vencimiento, que corresponda a la Página configurada, los permisos concedidos y, cuando Meta las informa, las tareas de la Página; su campo `checks` separa lo verificado de lo que solo prueba una publicación real.

### Configuración manual en Spotify Developer

1. Con la cuenta propietaria (en Development Mode se requiere Spotify **Premium**), crear una app en el Spotify Developer Dashboard, elegir la Web API y registrar la redirect URI `http://127.0.0.1:8888/callback` (IP loopback literal; `localhost` no se acepta). El client id y el secret están en la configuración de la app.
2. Ejecutar `bash scripts/setup-github-secrets.sh` y aceptar la autorización OAuth. Pide solo `playlist-modify-public` y `playlist-read-private` (listar las playlists de la cuenta para encontrar una por nombre lo exige, aunque sean públicas; en Development Mode `GET /users/{id}/playlists` responde 403), abre un servidor temporal en `127.0.0.1:8888` y guarda el refresh token en GitHub (y en Parameter Store si se pide) sin imprimirlo. WSL 2 reenvía `127.0.0.1` al navegador de Windows.
3. El refresh token puede revocarse o vencer; la sincronización falla entonces con `invalid_grant` y hay que repetir el paso 2 y después **sync-secrets**. Un token conserva los scopes concedidos al emitirse: después de un cambio de scopes, reautorizar antes de la próxima sincronización. Para reautorizar sin volver a escribir las credenciales de la app: `AWS_PROFILE=architect AWS_REGION=us-east-1 node scripts/spotify-authorize.ts --from-ssm --github-secret --store`.

4. `AWS_PROFILE=PERFIL_AUTORIZADO node scripts/playlist.ts sync` es un dry-run: no modifica playlists ni registros de sincronización, y solo considera días terminados en todas las zonas (desde las 12:00 UTC de D+1). Con un registro guardado de la playlist del año, lee la playlist real y reporta lo que agregaría; sin registro, no consulta Spotify y el resultado es una cota superior (al escribir se reutiliza una playlist existente con el mismo nombre en vez de duplicarla). Su única escritura posible es guardar en Parameter Store un refresh token que Spotify haya rotado (requiere `ssm:PutParameter`), porque descartarlo podría invalidar la autorización. Si ese guardado falla, la ejecución se aborta (código 1). `--write` es la única forma de crear playlists o agregar canciones. Si el script rota y guarda el token mientras una Lambda de playlist está caliente, esa instancia sigue con el token anterior hasta un arranque en frío: no ejecutar el script mientras el Scheduler de playlist pueda estar corriendo.

### Credenciales del curador autónomo

El curador lee `/tracks365/openai/api-key` (obligatoria) y `/tracks365/openai/model` (opcional, por defecto `gpt-6-luna`) de Parameter Store. Ingresá la clave vos mismo, sin que pase por el historial del shell, un archivo o un log:

```bash
read -rs -p "Clave de OpenAI: " OPENAI_KEY; echo
aws --profile PERFIL_AUTORIZADO --region us-east-1 ssm put-parameter --name /tracks365/openai/api-key --type SecureString --overwrite --value "$OPENAI_KEY"
unset OPENAI_KEY
aws --profile PERFIL_AUTORIZADO --region us-east-1 ssm put-parameter --name /tracks365/openai/model --type String --overwrite --value gpt-6-luna
```

Cambiar el modelo no requiere desplegar. Estos parámetros vuelven a usarse: no hay que borrarlos.

### Operación editorial

El tick editorial solo escribe después de la carga inicial (`CONFIG/editorial-model`) y de `node scripts/editorial.ts tick enable --reason=M --write`; `tick disable` lo pausa sin release. Orden para encenderlo: desplegar la fundación (crea `tracks365-admin` y `tracks365-editorial`), desplegar la API con `editorialScheduleEnabled: false`, verificar la carga inicial, correr `tick enable` y recién después publicar el cambio a `editorialScheduleEnabled: true`. Los correos de avisos necesitan una suscripción de correo manual al tópico `EditorialAlertsTopicArn` (salida de `tracks365-api`); el stack no crea ninguna.

La API protegida (salida `AdminApiUrl`) solo acepta pedidos SigV4 de principales de la cuenta con este permiso, que agrega un administrador:

```json
{
  "Effect": "Allow",
  "Action": "execute-api:Invoke",
  "Resource": "arn:aws:execute-api:us-east-1:650387442642:<api-id>/$default/*/api/admin/*"
}
```

Asignar ese permiso al rol de operador, acotado a los métodos y rutas que necesita. La Lambda registra el ARN autenticado en el historial. Su propio rol lee la configuración, los avisos y los registros de cierre, y escribe las particiones editoriales que usan las rutas. Las bajas se limitan a `TRACK` y `CLAIM`. Las ediciones extraordinarias (`EXTRA`) solo las crea este rol; la Lambda pública las lee y el tick editorial las consulta sin poder escribirlas.

Ejemplo de consulta: `AWS_PROFILE=PERFIL_OPERADOR ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts alerts --json`.

En producción, la resource policy de la tabla niega esas escrituras a los perfiles SSO: `tick status`, `tick enable`, `tick disable` y `alerts resolve` se ejecutan con las acciones de `editorial-load` de la sección siguiente.

### Operación desde GitHub Actions (`editorial-load`)

El workflow manual **editorial-load** corre solo desde `main`, en el entorno `editorial-load` (revisores obligatorios: cada ejecución se aprueba ahí). Como el repositorio es público, el resumen del run muestra solo estados y conteos; el informe completo queda en el bucket privado (en estas acciones, `editorial-load/<run>/informes/<acción>-<run_id>.json` y `.stderr.txt`), y se lee con un perfil autorizado sobre el bucket. `run` es un identificador propio (`^[a-z0-9][a-z0-9-]{2,40}$`) que agrupa los informes. Ejemplos con `gh` (también se pueden despachar desde la pestaña Actions):

```bash
W="gh workflow run editorial-load.yml --repo matigaleanodev/daywave-api --ref main"
```

**Tick y avisos** (rol `tracks365-editorial-loader`, que ya lee y escribe `CONFIG`, `JOB` y `ALERT`; no cambia la fundación). No descargan insumos ni hacen backup. Las escrituras exigen `reason`.

| Acción          | Comando                                                                             | Ejecuta                                                         | Resumen                                               |
| --------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------- |
| `tick-status`   | `$W -f action=tick-status -f run=<run>`                                             | `editorial.ts tick status --json`                               | modelo activo, habilitado, candado y último tick      |
| `tick-enable`   | `$W -f action=tick-enable -f run=<run> -f reason="<motivo>"`                        | `editorial.ts tick enable --reason=… --write --json`            | cambio, escrito y estado final                        |
| `tick-disable`  | `$W -f action=tick-disable -f run=<run> -f reason="<motivo>"`                       | `editorial.ts tick disable --reason=… --write --json`           | cambio, escrito y estado final                        |
| `alert-resolve` | `$W -f action=alert-resolve -f run=<run> -f alert_key=<clave> -f reason="<motivo>"` | `editorial.ts alerts resolve <clave> --reason=… --write --json` | cambio, nivel y estado (nunca la clave ni el resumen) |

`tick-enable` falla sin `CONFIG/editorial-model` (carga inicial verificada) y solo tiene efecto si además el Scheduler `tracks365-editorial-tick` está habilitado; `tick-disable` es la pausa sin release. `alert_key` debe tener la forma de una clave de aviso (`^[a-z][a-z-]*(#[A-Za-z0-9_.:-]{1,80}){0,3}$`); las claves abiertas se consultan con `AWS_PROFILE=PERFIL_OPERADOR ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts alerts`. Un aviso resuelto se reabre si el tick vuelve a detectar el problema.

**Insumos de carga sin datos de Spotify.** En `dry-run` y `load`, después de verificar el manifiesto y antes de ejecutar, el workflow corre `node scripts/spotify-purge.ts --check-file=…` sobre los seis JSON de insumos y falla si alguno trae IDs, URI, URL o portadas de Spotify (informa solo rutas). `catalog/spotify-links.json` sigue siendo obligatorio en el manifiesto, con el formato propio (veredicto, método, motivos y fecha por grabación). `rollback` no lo verifica, porque deshace una carga con sus insumos originales.

#### Limpieza de datos de Spotify

Acciones `spotify-purge-dry-run`, `spotify-purge-backup`, `spotify-purge-write` y `spotify-purge-verify` con el rol temporal `tracks365-spotify-purge`, asumido por OIDC solo desde el entorno `editorial-load`. Permisos exactos: `dynamodb:Scan` sobre la tabla; `GetItem` sobre las particiones que corrige; `UpdateItem` sobre `TRACK`, `EXTRA`, `PLAYLIST` y `PLAYLIST#*`; `PutItem` sobre `LINK`, `REQ` y `EVENT#*`; `DeleteItem` sobre `CLAIM` y `ARTIST` (reservas legadas `id#…`); `CreateBackup` y `DescribeBackup`; `s3:GetObject` sobre `editorial-load/*/identificaciones.json` y `s3:PutObject` sobre `editorial-load/*/informes/spotify-purge-*`. Sin Parameter Store ni otros servicios. Boundary `tracks365-distribution-ceiling`. Está en `TABLE_WRITER_ROLES`.

Orden previo (una vez, antes de la primera escritura):

1. Integrar este código en `main` con el despliegue de la API pausado (`DAYWAVE_PAUSE_API_DEPLOY=true`) y ejecutar **foundation** en este orden: `update-iam` (nueva versión de `tracks365-distribution-ceiling` y política `project` del rol de CloudFormation de la fundación, que ahora incluye el rol nuevo), `plan` y `apply`. Este rol agrega al change set solo `Add spotifypurgeRole (AWS::IAM::Role)`; junto con el resto de este release, también trae el `Modify` de los roles cuyos permisos cambian (como `tracks365-http`), y nunca un `Remove` ni un reemplazo. Si hay que aplicarlo antes de integrar, lo hace un administrador desde la rama del release con "Cambios de roles antes de un release", después de publicar esa boundary y esa política.
2. Desplegar la API: la resource policy de la tabla suma el rol a los escritores. Es el mismo release que deja de guardar datos de Spotify, así que la limpieza siempre corre después de él.
3. Opcional: subir las identificaciones aprobadas a `s3://tracks365-assets-650387442642-us-east-1/editorial-load/<run>/identificaciones.json` con un perfil autorizado (el formato lo valida `src/privacy/identifications.ts`).

Procedimiento (cada paso se aprueba en el entorno `editorial-load`):

```bash
$W -f action=spotify-purge-dry-run -f run=<run> [-f identifications=true]
# Revisar el resumen y el informe en S3. Con identificaciones, anotar el hash que muestra el resumen.
$W -f action=spotify-purge-backup -f run=<run>
# Confirmar que el backup esté disponible y guardar el ARN del resumen.
# Confirmar el alcance exacto y obtener autorización expresa antes de la escritura.
$W -f action=spotify-purge-write -f run=<run> -f backup_arn=<arn> -f confirm=tracks365-tracks [-f identifications=true -f inputs_sha256=<hash>]
$W -f action=spotify-purge-verify -f run=<run> [-f identifications=true]
```

- La acción de backup crea el respaldo bajo demanda `spotify-purge-<run>-<run_id>` y espera a que esté disponible. La escritura comprueba que ese respaldo sea de la misma tabla y del mismo `run`, que siga disponible y que se indique `confirm=tracks365-tracks`. Con identificaciones también comprueba el hash del archivo revisado en el ensayo.
- El resumen muestra solo el código de salida y conteos (recorridos, con datos, escritos, revisión manual, conflictos, ítems por partición y estados de las identificaciones). Las claves de los ítems y las grabaciones quedan en el informe de S3.
- Códigos: `write` sale 2 si quedaron ítems en revisión manual o en conflicto (repetir la escritura y revisar el informe); `verify` sale 1 si queda algún dato de Spotify o alguna identificación del archivo no quedó como se aprobó.

Pasos de administrador después de un `verify` en 0 (no los hace ningún workflow; borrar es irreversible):

1. Insumos viejos en S3: los de la carga 11b (`editorial-load/<run>/catalog/spotify-links.json` y cualquier otro insumo que `--check-file` marque) guardan IDs. El bucket tiene versionado, así que borrar el objeto deja una marca y las versiones anteriores vencen a los 30 días. Para borrarlas ya, listar con `aws --profile PERFIL_ADMIN s3api list-object-versions --bucket tracks365-assets-650387442642-us-east-1 --prefix editorial-load/<run>/catalog/spotify-links.json` y borrar cada versión con `s3api delete-object --version-id`.
2. Backups bajo demanda con datos anteriores a la limpieza: `aws --profile PERFIL_ADMIN dynamodb list-backups --table-name tracks365-tracks --backup-type USER` muestra los `editorial-load-*` y `spotify-purge-*`. Borrarlos con `dynamodb delete-backup --backup-arn …` cuando ya no se necesiten para rollback.
3. La recuperación point-in-time conserva 35 días de la tabla anterior a la limpieza y vence sola. No se desactiva: la resource policy solo deja cambiarla al rol de CloudFormation del stack.

**Retiro del rol `tracks365-spotify-purge`.** Es temporal: se retira después del estreno, cuando `verify` dé 0 y no haga falta repetir la limpieza. En un cambio posterior, quitar el rol de `BOUNDARY_ROLES`, `rolePolicies`, `roleTrust` y `TABLE_WRITER_ROLES` (y `SPOTIFY_PURGE_PARTITIONS`), el job `spotify-purge` y sus acciones del workflow, y su entrada de `scripts/simulate-table-isolation.ts`; correr `npm run admin:policies`. Orden: primero el release de la API (la tabla deja de admitirlo como escritor); después el cambio de fundación, que tiene un `Remove` de `spotifypurgeRole` y por eso lo aplica un administrador con el procedimiento de "Cambios de roles antes de un release", verificando que sea el único `Remove`, mientras el rol de CloudFormation de la fundación conserva la política `project` actual; por último, publicar la boundary `distribution` y la política `project` regeneradas. Puede ir junto con el retiro del rol `generate`.

### Sonda de aislamiento de escritura de la tabla

La tabla tiene una resource policy que niega las escrituras de ítems a toda identidad fuera de `TABLE_WRITER_ROLES`. `probe` lo comprueba con la identidad real y sin escribir: cada llamada lleva una condición que ningún ítem puede cumplir, sobre la clave de orden reservada `__probe__`. DynamoDB responde `ConditionalCheckFailed` (autorizado, no escribe nada) o `AccessDenied` (denegado, con su origen: resource policy, política de identidad o boundary); cualquier otra respuesta es `inconclusive` y no prueba nada sobre la autorización. Un éxito sería una escritura real y se informa como `unexpected-success` (hace fallar la ejecución). `BatchWriteItem`, `INSERT` y `DELETE` de PartiQL y las transacciones PartiQL no aceptan una condición imposible, así que no se sondean (la salida las lista): solo las cubren la simulación de IAM y el texto de la política.

- `node scripts/editorial.ts probe table` con `AWS_PROFILE` (perfiles SSO, que deben quedar denegados) o desde GitHub Actions: la acción `probe` de `editorial-load` (rol `tracks365-editorial-loader`, matriz guardada en S3 y conteos en el resumen) y la etapa `probe-social` de `foundation` (rol `tracks365-social-operator`).
- Las Lambdas con rol de escritura (admin, editorial, playlist, xpost, social) responden a `aws lambda invoke --invocation-type RequestResponse --payload '{"daywaveProbe":"table-write-isolation"}'` con la matriz de su propio rol de ejecución, sin ejecutar su tarea (verificar que la respuesta tenga `version: 1`; un evento mal escrito se rechaza y nunca corre como la tarea real). Solo puede enviarlo quien ya puede invocar la función.
- Orden de ejecución: las llamadas corren una por vez. Las siete operaciones de una partición comparten la misma clave reservada y en paralelo chocan (`TransactionConflict`), lo que deja el veredicto sin clasificar. Solo se reintenta un conflicto transitorio (`TransactionConflict`), hasta 3 veces con esperas de 200, 800 y 2000 ms; la evidencia de cada intento queda en `attempts`. Un conflicto persistente sigue siendo `inconclusive`; las denegaciones, otros errores y los éxitos nunca se reintentan.
- Códigos de salida del paso del workflow (`scripts/probe-run.sh`): el de la propia sonda si no es 0; `74` si no se pudo guardar el informe en S3; `65` si el informe falta o está incompleto. La matriz y el stderr se guardan siempre (`<prefijo>.json` y `<prefijo>.stderr.txt` en S3, privado) aunque la sonda falle; el log público solo lleva conteos, tamaños, códigos y los pares operación-partición autorizados o no concluyentes. `probe-social` no tiene destino en S3 (su rol no puede escribir en el bucket de assets y no se amplió ningún permiso), así que imprime la matriz (solo operaciones, particiones y veredictos) y el stderr redactado (primeras 30 líneas; cualquier salida que no sea el informe también se redacta).
- `AWS_PROFILE=P ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts probe api`: una lectura firmada (espera 200) y una petición sin firmar (espera 401 o 403) a la API administrativa.
- `AWS_PROFILE=observer node scripts/probe-verify.ts matriz.json --role=<rol>` (o `--sso=<nombre>`): compara la matriz ejecutada con el simulador de IAM para la misma identidad y falla ante cualquier desacuerdo. Solo lee.
- No alcanzables sin ampliar una relación de confianza o agregar infraestructura: los roles `prepare` y `execute` (los asumen los entornos `plan` y `production` de `build and deploy`) y `cloudformation` (lo asume el servicio). Quedan cubiertos por la simulación y el texto de la política.

### Herramientas del operador

CLIs privados con un `AWS_PROFILE` autorizado; solo los casos de uso editoriales se exponen también, por la API protegida.

- `node scripts/catalog.ts list [--json]`: todo el catálogo en orden de fecha con estado (`published`, `prepared`, `incomplete`), título, artista, nota y fechas sin canción. Solo lee.
- `node scripts/maintenance.ts replace --date=AAAA-MM-DD --file=cancion.json [--write]`: reemplaza una canción cuya fecha todavía no empezó en ninguna zona (UTC+14), con la misma validación y reglas de repetición que `load-track`. Si la nueva no se puede guardar, devuelve la anterior e informa qué quedó en la fecha. `remove` rechaza las mismas fechas. Una canción publicada solo admite `edit-description`; una incompleta en una fecha ya iniciada sigue sin publicarse hasta que la corrija un administrador.
- `node scripts/spotify-check.ts <search|track> [--market=XX]`: consultas de solo lectura a Spotify con las credenciales de la app, solo para uso humano local (imprimen datos de Spotify en la terminal; nunca se pegan en herramientas de IA). `node scripts/spotify-check.ts verify-playback [--from=AAAA-MM-DD] [--days=N]` resuelve bajo demanda (mercado AR) las ediciones programadas y los siete respaldos del banco y muestra solo veredictos propios, sin IDs; sale con código 2 si alguno no está `available`.
- `node scripts/playlist.ts info`: cuenta autorizada y playlists anuales registradas con su titular.
- `node scripts/playlist.ts rehearse [--write] [--playlist-id=ID] [--sample=archivo.json] [--now=ISO]`: corre la sincronización real contra una playlist de ensayo de la cuenta autorizada, con canciones de muestra en memoria. Por defecto usa la playlist pública `Daywave - Test` de la cuenta (con `--write` la crea si falta; rechaza nombres de playlist anual), una muestra integrada de tres canciones conocidas que se resuelven en Spotify con fechas 2027-01-01 a 2027-01-03, y el reloj `2027-01-03T12:30:00Z`, así que solo entran las dos primeras fechas. Rechaza playlists anuales registradas, playlists de otro titular y muestras con canciones del catálogo todavía no elegibles para una playlist pública; con `--write` corre dos veces y falla si la segunda agrega algo.

### CORS

`corsAllowedOrigins` de `deploy/production.json` llega al synth como `CORS_ALLOWED_ORIGINS`. `infra/config.ts` es el único lugar que lo valida:

- Orígenes con forma `esquema://host[:puerto]`, sin ruta ni barra final; los duplicados se ignoran.
- `*` se rechaza. Se exige `https`, salvo `http` para `localhost` / `127.0.0.1`.
- Lista vacía = sin configuración CORS.
- El archivo tiene la lista **completa** de orígenes de producción: el dominio público del frontend (`daywave.club`) y el anterior (`daywave.matiasgaleano.dev`), que redirige al nuevo. El desarrollo local del frontend usa fixtures o una API local, no la de producción.

Probalo con `curl -i -H "Origin: https://<origen>" <url-api>/api/tracks` y buscá `access-control-allow-origin`.

## Rollback

Los datos no forman parte de ningún rollback: la tabla tiene `DeletionPolicy: Retain` y recuperación point-in-time, y ningún paso de esta sección la modifica.

- **Falla el despliegue.** Si el change set falla, CloudFormation vuelve solo al template anterior y el job `deploy` termina en error. Antes de reintentar, leé el estado real del stack (`aws --profile PERFIL_AUTORIZADO --region us-east-1 cloudformation describe-stacks --stack-name tracks365-api`): `UPDATE_ROLLBACK_COMPLETE` admite un nuevo despliegue; cualquier otro estado se revisa a mano. Un workflow fallido después de `deploy` no implica que producción haya quedado sin cambios.
- **Una versión publicada falla.** La corrección es un `release/x.x.x` nuevo hacia `main` con el arreglo o la reversión del cambio; el merge lo despliega con las mismas verificaciones. Para frenar los procesos editoriales, ese release deja los cuatro flags de Scheduler en `false`. Una reversión conserva en `corsAllowedOrigins` el origen del frontend publicado mientras lo use, y el test de configuración lo exige.
- **Orden obligatorio para revertir permisos.** Los roles se agregan, nunca se reemplazan: una versión anterior de la API funciona con una fundación más nueva, pero no al revés. Revertir en este orden, cada paso después de que el anterior terminó bien:
  1. La API, a una versión que ya no use los roles ni los permisos nuevos (un release; mientras tanto CloudFormation necesita esos permisos para borrar los recursos que sobran).
  2. Para revertir a la boundary única, verificá que la política anterior siga disponible con la versión guardada y restaurá primero la política transitoria del rol de CloudFormation de la fundación.
  3. La fundación, con un change set del template anterior guardado y los mismos comandos de "Cambios de roles antes de un release". En este caso el change set puede incluir `Remove` solo de los roles que agregó el release revertido y que la API ya no usa; ningún reemplazo ni cambio en el bucket.
  4. La política `project` de `tracks365-foundation-cloudformation`, con `iam put-role-policy` y la copia guardada antes del cambio (la anterior no puede borrar los roles nuevos).
  5. Si cambió una versión de los ceilings, seleccioná la versión guardada con `iam set-default-policy-version` en la política correspondiente. Conservá cualquier boundary que todavía use un rol.
- **Falla al migrar la fundación.** La política transitoria permite que CloudFormation restaure la boundary de los roles existentes. Mantenela hasta verificar `UPDATE_ROLLBACK_COMPLETE`, comprobá los ARN en uso y restaurá la política administrativa guardada si cancelás la migración. Si el stack queda en `UPDATE_ROLLBACK_FAILED`, un administrador debe comprobar que la boundary anterior y la política transitoria sigan disponibles antes de continuar el rollback.
- **Rollback trabado.** Si un rollback de `tracks365-api` queda en `UPDATE_ROLLBACK_FAILED`, un administrador lo destraba con `cloudformation continue-update-rollback --stack-name tracks365-api` (y `--resources-to-skip` solo para recursos que se verificaron a mano); `tracks365-execute` no tiene ese permiso.

## Alarmas

El stack no declara alarmas de CloudWatch. Los errores de las funciones se revisan en sus logs y en las métricas básicas de Lambda. El tópico de avisos sigue recibiendo los avisos editoriales.
