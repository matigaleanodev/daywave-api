import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/probe-run.sh');
const REPORT = JSON.stringify({
  version: 1,
  results: [
    { operation: 'PutItem', partition: 'DISTPRE', verdict: 'authorized', evidence: 'x' },
    { operation: 'PutItem', partition: 'TRACK', verdict: 'denied', evidence: 'y' },
  ],
  summary: { authorized: 1, denied: 1, inconclusive: 0, 'unexpected-success': 0 },
});
// Se arman en tiempo de ejecución: un literal con forma de clave frena el escaneo de secretos del push.
const AKID = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const LONG = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789abcd'].join('');
const SECRET = `arn:aws:sts::650387442642:assumed-role/rol/sesion ${LONG}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'probe-run-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const script = (name: string, body: string) => {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

function run(
  args: string[],
  {
    stdout = '',
    stderr = '',
    code = 0,
    s3 = 'ok',
  }: { stdout?: string; stderr?: string; code?: number; s3?: 'ok' | 'fail' | 'fail-stderr' },
) {
  const probe = script(
    'probe.sh',
    `printf '%s' '${stdout}'; printf '%s' '${stderr}' >&2; exit ${code}`,
  );
  const aws = script(
    'aws.sh',
    `echo "$@" >> '${dir}/aws.log'; ${s3 === 'fail' ? 'exit 1' : s3 === 'fail-stderr' ? 'case "$*" in *.stderr.txt*) exit 1;; esac; exit 0' : 'exit 0'}`,
  );
  const summary = path.join(dir, 'summary.md');
  const result = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PROBE_CMD: probe, AWS_BIN: aws, GITHUB_STEP_SUMMARY: summary },
  });
  const read = (file: string) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  return { ...result, summary: read(summary), awsLog: read(path.join(dir, 'aws.log')) };
}

const S3 = ['--s3', 's3://bucket/informes/probe-1'];

describe('probe-run.sh', () => {
  it('éxito: guarda la matriz y el stderr y sale con 0', () => {
    const r = run(S3, { stdout: REPORT });
    expect(r.status).toBe(0);
    expect(r.awsLog).toContain('s3://bucket/informes/probe-1.json');
    expect(r.awsLog).toContain('s3://bucket/informes/probe-1.stderr.txt');
    expect(r.summary).toContain('código de la sonda: 0');
    expect(r.summary).toContain('informe: valid');
    expect(r.summary).toContain('autorizado: PutItem DISTPRE');
  });

  it('fallo de la sonda: conserva su código, guarda igual y no lo confunde con el almacenamiento', () => {
    const r = run(S3, { stdout: REPORT, code: 3, stderr: SECRET });
    expect(r.status).toBe(3);
    expect(r.awsLog).toContain('probe-1.json');
    expect(r.summary).toContain('almacenamiento: ok');
    expect(r.stdout).toContain('::error::La sonda terminó con código 3');
    expect(r.stdout).not.toContain('No se pudo guardar');
  });

  it('el stderr nunca llega al log ni al resumen en modo S3', () => {
    const r = run(S3, { stdout: REPORT, code: 1, stderr: SECRET });
    for (const text of [r.stdout, r.stderr, r.summary]) {
      expect(text).not.toContain('650387442642');
      expect(text).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    }
  });

  it('informe incompleto con código 0: se guarda lo que haya y falla con 65', () => {
    const r = run(S3, { stdout: '{"version":1,"results":[' });
    expect(r.status).toBe(65);
    expect(r.summary).toContain('informe: incomplete');
    expect(r.awsLog).toContain('probe-1.json');
    const inconsistent = run(S3, { stdout: REPORT.replace('"denied":1', '"denied":9') });
    expect(inconsistent.status).toBe(65);
  });

  it('sin informe y código distinto de cero: conserva el código y lo dice', () => {
    const r = run(S3, { code: 7, stderr: 'boom' });
    expect(r.status).toBe(7);
    expect(r.summary).toContain('informe: missing');
  });

  it('error de almacenamiento: falla con 74 y lo distingue de la sonda', () => {
    const r = run(S3, { stdout: REPORT, s3: 'fail' });
    expect(r.status).toBe(74);
    expect(r.summary).toContain('almacenamiento: failed');
    expect(r.stdout).toContain('No se pudo guardar el informe en S3; no es un fallo de la sonda');
    expect(r.stdout).not.toContain('La sonda terminó con código');
  });

  it('sonda y almacenamiento fallan a la vez: conserva el código de la sonda y reporta ambos', () => {
    const r = run(S3, { stdout: REPORT, code: 2, s3: 'fail' });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('La sonda terminó con código 2');
    expect(r.stdout).toContain('No se pudo guardar');
  });

  it('modo --log: la matriz va al log y el stderr solo redactado', () => {
    const r = run(['--log'], { stdout: REPORT, stderr: SECRET, code: 1 });
    expect(r.status).toBe(1);
    expect(r.awsLog).toBe('');
    expect(r.stdout).toContain('::group::matriz');
    expect(r.stdout).toContain('<arn>');
    expect(r.stdout).not.toContain('650387442642');
    expect(r.stdout).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  });

  it('modo --log: una salida que no es el informe se redacta y no se imprime tal cual', () => {
    const r = run(['--log'], { stdout: `Error: ${SECRET} ${AKID}`, code: 1 });
    expect(r.stdout).toContain('salida no válida, redactada');
    expect(r.stdout).toContain('<arn>');
    expect(r.stdout).toContain('<clave>');
    expect(r.stdout).not.toContain('650387442642');
    expect(r.stdout).not.toContain(AKID);
    expect(r.stdout).not.toContain('"summary"');
  });

  it('sube también el stderr cuando la sonda falla y dice qué archivo no se guardó', () => {
    const failed = run(S3, { stdout: REPORT, code: 1, stderr: 'x' });
    expect(failed.awsLog).toContain('probe-1.stderr.txt');
    const partial = run(S3, { stdout: REPORT, s3: 'fail-stderr' });
    expect(partial.status).toBe(74);
    expect(partial.summary).toContain('falló: probe-1.stderr.txt');
    expect(partial.summary).not.toContain('probe-1.json)');
  });

  it('un resumen mal repartido o un veredicto desconocido no es un informe válido', () => {
    const skewed = REPORT.replace('"authorized":1,"denied":1', '"authorized":2,"denied":0');
    expect(run(S3, { stdout: skewed }).status).toBe(65);
    const unknown = REPORT.replace('"verdict":"denied"', '"verdict":"raro"');
    expect(run(S3, { stdout: unknown }).status).toBe(65);
  });

  it('exige un modo y un destino válidos', () => {
    expect(run([], {}).status).toBe(2);
    expect(run(['--s3', 'bucket/x'], {}).status).toBe(2);
  });
});
