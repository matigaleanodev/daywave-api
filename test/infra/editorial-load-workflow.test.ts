import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENTS, TABLE_NAME } from '../../infra/delivery.ts';

const workflow = readFileSync(
  new URL('../../.github/workflows/editorial-load.yml', import.meta.url),
  'utf8',
);
const job = (name: string) => {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(0);
  const next = workflow.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  return workflow.slice(start, next < 0 ? undefined : start + 1 + next);
};
/** Pasos de un job, en orden, por su nombre (o el comando si no tiene). */
const steps = (text: string) =>
  text
    .split(/\n {6}- /)
    .slice(1)
    .map((body) => ({ name: /^(?:name: )?(.*)/.exec(body)![1]!, body }));
const step = (text: string, name: string) => {
  const found = steps(text).find((s) => s.name.startsWith(name));
  expect(found, name).toBeDefined();
  return found!.body;
};
const index = (text: string, name: string) => steps(text).findIndex((s) => s.name.startsWith(name));

describe('workflow editorial-load', () => {
  const load = job('load');
  const purge = job('spotify-purge');

  it('ofrece las operaciones del estreno sin cambiar las existentes', () => {
    for (const action of [
      'dry-run',
      'load',
      'rollback',
      'probe',
      'tick-status',
      'tick-enable',
      'tick-disable',
      'alert-resolve',
      'spotify-purge-dry-run',
      'spotify-purge-backup',
      'spotify-purge-write',
      'spotify-purge-verify',
    ]) {
      expect(workflow).toMatch(new RegExp(`^ {12}${action},$`, 'm'));
    }
    for (const input of ['alert_key:', 'identifications:', 'confirm:', 'backup_arn:']) {
      expect(workflow).toContain(`\n      ${input}\n`);
    }
  });

  it('cada job corre solo desde main en el entorno con revisores y con su propio rol', () => {
    for (const [text, role] of [
      [load, 'tracks365-editorial-loader'],
      [purge, 'tracks365-spotify-purge'],
    ] as const) {
      expect(text).toContain(`environment: ${ENVIRONMENTS.editorialLoad}`);
      expect(text).toContain("github.ref == 'refs/heads/main'");
      expect(text).toContain(`role-to-assume: arn:aws:iam::650387442642:role/${role}`);
      expect(text).toContain(`assumed-role/${role}/*`);
      expect(text.match(/role-to-assume:/g)).toHaveLength(1);
    }
    expect(load).toContain("!startsWith(inputs.action, 'spotify-purge-')");
    expect(purge).toContain("startsWith(inputs.action, 'spotify-purge-')");
  });

  it('tick y avisos: exigen motivo y clave estricta, saltean insumos y backup, y no imprimen detalles', () => {
    const validate = step(load, 'Validar entradas');
    expect(validate).toMatch(/rollback \| tick-enable \| tick-disable \| alert-resolve\)/);
    expect(validate).toContain(String.raw`key_re='^[a-z][a-z-]*(#[A-Za-z0-9_.:-]{1,80}){0,3}$'`);
    expect(step(load, 'Descargar insumos privados')).toContain(
      "if: inputs.action == 'dry-run' || inputs.action == 'load' || inputs.action == 'rollback'",
    );
    expect(step(load, 'Backup previo')).toContain(
      "if: inputs.action == 'load' || inputs.action == 'rollback'",
    );
    const tick = step(load, 'Tick editorial y avisos');
    expect(tick).toContain(
      "if: startsWith(inputs.action, 'tick-') || inputs.action == 'alert-resolve'",
    );
    expect(tick).toContain('tick-status)   cmd=(tick status --json)');
    expect(tick).toContain('tick-enable)   cmd=(tick enable --reason="$REASON" --write --json)');
    expect(tick).toContain('tick-disable)  cmd=(tick disable --reason="$REASON" --write --json)');
    expect(tick).toContain(
      'alert-resolve) cmd=(alerts resolve "$ALERT_KEY" --reason="$REASON" --write --json)',
    );
    // Los textos libres solo llegan por variables de entorno, nunca interpolados en el script.
    expect(tick).not.toMatch(/run: \|[\s\S]*\$\{\{ inputs\./);
    // El resumen es solo estado: ni el motivo, ni la clave, ni el resumen del aviso.
    expect(tick).not.toMatch(/echo[^\n]*\$(REASON|ALERT_KEY)/);
    const script = tick.slice(tick.indexOf('run: |'));
    expect(script).not.toMatch(/\.summary|\.reason|\.key\b|\.detail/);
    expect(tick).toContain('editorial-load/$RUN_ID/informes/$ACTION-');
  });

  it('una carga nueva falla si los insumos traen datos de Spotify', () => {
    const check = step(load, 'Verificar que los insumos no traen datos de Spotify');
    expect(check).toContain("if: inputs.action == 'dry-run' || inputs.action == 'load'");
    expect(check).toContain('node scripts/spotify-purge.ts "${files[@]}"');
    for (const file of [
      'catalog/catalog.json',
      'catalog/import-run.json',
      'catalog/spotify-links.json',
      'programacion.json',
      'aceptaciones.json',
      'textos-x.json',
    ]) {
      expect(check).toContain(file);
    }
    expect(check).toContain('--check-file=');
    const order = ['Descargar insumos privados', 'Verificar que los insumos', 'Ejecutar'];
    const positions = order.map((name) => index(load, name));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('limpieza: confirma la tabla, ata las identificaciones al ensayo y exige un backup disponible de la misma corrida', () => {
    const validate = step(purge, 'Validar entradas');
    expect(validate).toContain('[ "$CONFIRM" = "$TABLE" ]');
    expect(purge).toContain(`TABLE: ${TABLE_NAME}`);
    expect(validate).toContain('[[ "$EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ ]]');
    const download = step(purge, 'Descargar el archivo de identificaciones');
    expect(download).toContain('if: inputs.identifications');
    expect(download).toContain('editorial-load/$RUN_ID/identificaciones.json');
    expect(download).toContain('[ "$sha" != "$EXPECTED_SHA256" ]');
    const backup = step(purge, 'Crear backup previo');
    expect(backup).toContain("if: inputs.action == 'spotify-purge-backup'");
    expect(backup).toContain('aws dynamodb create-backup');
    expect(backup).toContain('test "$status" = AVAILABLE');
    const verifyBackup = step(purge, 'Verificar el backup aprobado');
    expect(verifyBackup).toContain("if: inputs.action == 'spotify-purge-write'");
    expect(verifyBackup).toContain('aws dynamodb describe-backup --backup-arn "$BACKUP_ARN"');
    expect(verifyBackup).not.toContain('create-backup');
    expect(verifyBackup).toContain('.BackupDetails.BackupStatus == "AVAILABLE"');
    expect(verifyBackup).toContain('.SourceTableDetails.TableArn');
    expect(verifyBackup).toContain('.BackupDetails.BackupName');
    expect(index(purge, 'Verificar el backup aprobado')).toBeLessThan(
      index(purge, 'Ejecutar la limpieza'),
    );
    const run = step(purge, 'Ejecutar la limpieza');
    expect(run).toContain("if: inputs.action != 'spotify-purge-backup'");
    expect(run).toContain('spotify-purge-write) args+=(--write --confirm="$CONFIRM")');
    expect(run).toContain('spotify-purge-verify) args+=(--verify)');
    expect(run).toContain('--identifications="$RUNNER_TEMP/in/identificaciones.json"');
    expect(run).toContain('editorial-load/$RUN_ID/informes/$ACTION-');
    // Solo conteos: las claves de los ítems (fechas futuras) y las grabaciones quedan en S3.
    expect(run).toContain('.manual | length');
    expect(run).toContain('.conflicts | length');
    expect(run).not.toMatch(/\.manual\[|\.conflicts\[|\.links|recordingId|\.slot|\.date/);
  });

  it('los pasos que guardan un informe lo hacen aunque el comando falle', () => {
    for (const [text, name] of [
      [load, 'Ejecutar (el informe va solo a S3)'],
      [load, 'Tick editorial y avisos'],
      [purge, 'Ejecutar la limpieza'],
    ] as const) {
      const body = step(text, name);
      // El shell de Actions corre con -e: el código se captura con `|| code=$?`.
      expect(body, name).toMatch(/\ncode=0\n|\n {10}code=0\n/);
      expect(body, name).toMatch(/\|\| code=\$\?/);
      expect(body, name).not.toMatch(/\n {10}code=\$\?/);
      expect(body, name).toContain('exit "$code"');
    }
  });
});
