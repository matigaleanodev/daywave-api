import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveStackConfig } from '../../infra/config.ts';

const noContext = () => undefined;

describe('resolveStackConfig', () => {
  it('usa defaults seguros sin configuración', () => {
    expect(resolveStackConfig(noContext, {})).toEqual({
      corsAllowedOrigins: [],
      playlistSyncTime: { hour: 12, minute: 30 },
      playlistScheduleEnabled: false,
      xPostScheduleEnabled: false,
      editorialScheduleEnabled: false,
      socialScheduleEnabled: false,
      socialChannels: [],
    });
  });

  it('lee variables de entorno', () => {
    const config = resolveStackConfig(noContext, {
      CORS_ALLOWED_ORIGINS: 'http://localhost:4200, https://365tracks.example',
      PLAYLIST_SYNC_TIME_UTC: '13:15',
      PLAYLIST_SCHEDULE_ENABLED: 'true',
      X_POST_SCHEDULE_ENABLED: 'true',
      EDITORIAL_SCHEDULE_ENABLED: 'true',
      SOCIAL_SCHEDULE_ENABLED: 'true',
      SOCIAL_CHANNELS: 'threads, instagram,threads',
    });
    expect(config).toEqual({
      corsAllowedOrigins: ['http://localhost:4200', 'https://365tracks.example'],
      playlistSyncTime: { hour: 13, minute: 15 },
      playlistScheduleEnabled: true,
      xPostScheduleEnabled: true,
      editorialScheduleEnabled: true,
      socialScheduleEnabled: true,
      socialChannels: ['instagram', 'threads'],
    });
  });

  it('el contexto tiene prioridad sobre el entorno', () => {
    const context = (key: string) => (key === 'playlistSyncTimeUtc' ? '14:00' : undefined);
    expect(
      resolveStackConfig(context, { PLAYLIST_SYNC_TIME_UTC: '13:15' }).playlistSyncTime,
    ).toEqual({ hour: 14, minute: 0 });
  });

  it('el contexto en false gana sobre un entorno heredado en true', () => {
    const context = (key: string) =>
      ({ xPostScheduleEnabled: 'false', playlistScheduleEnabled: 'false' })[key];
    const config = resolveStackConfig(context, {
      X_POST_SCHEDULE_ENABLED: 'true',
      PLAYLIST_SCHEDULE_ENABLED: 'true',
    });
    expect(config.xPostScheduleEnabled).toBe(false);
    expect(config.playlistScheduleEnabled).toBe(false);
  });

  it('cada flag se resuelve de forma independiente', () => {
    const only = (key: string) => (k: string) => {
      if (k === key) return 'true';
      return k === 'xPostScheduleEnabled' || k === 'playlistScheduleEnabled' ? 'false' : undefined;
    };
    const xpost = resolveStackConfig(only('xPostScheduleEnabled'), {});
    expect([xpost.xPostScheduleEnabled, xpost.playlistScheduleEnabled]).toEqual([true, false]);
    const playlist = resolveStackConfig(only('playlistScheduleEnabled'), {});
    expect([playlist.xPostScheduleEnabled, playlist.playlistScheduleEnabled]).toEqual([
      false,
      true,
    ]);
  });

  it.each(['TRUE', 'True', '1', 'yes', '', ' '])(
    'rechaza el valor booleano %j en el contexto',
    (value) => {
      const context = (key: string) => (key === 'xPostScheduleEnabled' ? value : undefined);
      expect(() => resolveStackConfig(context, {})).toThrow(/boolean/);
      const playlist = (key: string) => (key === 'playlistScheduleEnabled' ? value : undefined);
      expect(() => resolveStackConfig(playlist, {})).toThrow(/boolean/);
    },
  );

  it.each([
    [{ X_POST_SCHEDULE_ENABLED: 'TRUE' }, /boolean/],
    [{ PLAYLIST_SCHEDULE_ENABLED: '1' }, /boolean/],
    [{ PLAYLIST_SCHEDULE_ENABLED: '' }, /boolean/],
    [{ PLAYLIST_SYNC_TIME_UTC: '00:00' }, /12:00 UTC or later/],
    [{ PLAYLIST_SYNC_TIME_UTC: '24:00' }, /playlist sync time/],
    [{ X_POST_SCHEDULE_ENABLED: 'yes' }, /boolean/],
    [{ PLAYLIST_SCHEDULE_ENABLED: 'yes' }, /boolean/],
    [{ PLAYLIST_SYNC_TIME_UTC: '11:59' }, /12:00 UTC or later/],
    [{ PLAYLIST_SYNC_TIME_UTC: '9:00' }, /playlist sync time/],
    [{ CORS_ALLOWED_ORIGINS: 'https://site.example/' }, /CORS origin/],
    [{ CORS_ALLOWED_ORIGINS: 'site.example' }, /CORS origin/],
    [{ CORS_ALLOWED_ORIGINS: '*' }, /wildcard/],
    [{ CORS_ALLOWED_ORIGINS: 'http://localhost:4200,*' }, /wildcard/],
    [{ CORS_ALLOWED_ORIGINS: 'http://365tracks.example' }, /https/],
    [{ CORS_ALLOWED_ORIGINS: 'ftp://localhost' }, /https/],
  ])('rechaza configuración inválida %j', (env, message) => {
    expect(() => resolveStackConfig(noContext, env)).toThrow(message);
  });
});

describe('orígenes CORS', () => {
  const origins = (value: string) =>
    resolveStackConfig(noContext, { CORS_ALLOWED_ORIGINS: value }).corsAllowedOrigins;

  it('acepta localhost por http y el dominio definitivo por https', () => {
    expect(origins('http://localhost:4200,https://365tracks.example')).toEqual([
      'http://localhost:4200',
      'https://365tracks.example',
    ]);
    expect(origins('http://127.0.0.1:4200')).toEqual(['http://127.0.0.1:4200']);
  });

  it('ignora espacios, entradas vacías y duplicados', () => {
    expect(origins(' http://localhost:4200 ,, http://localhost:4200 ')).toEqual([
      'http://localhost:4200',
    ]);
  });

  it('una lista vacía deja la API sin CORS', () => {
    expect(origins('')).toEqual([]);
  });

  describe('workflow de despliegue', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/build-and-deploy.yml', import.meta.url),
      'utf8',
    );
    const config = JSON.parse(
      readFileSync(new URL('../../deploy/production.json', import.meta.url), 'utf8'),
    ) as {
      corsAllowedOrigins: string[];
      playlistScheduleEnabled: boolean;
      xPostScheduleEnabled: boolean;
      editorialScheduleEnabled: boolean;
      socialScheduleEnabled: boolean;
      socialChannels: string[];
    };

    it('se dispara al integrar en main y admite ejecución manual sin inputs', () => {
      expect(workflow).toMatch(
        /^on:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:\n/m,
      );
      expect(workflow).not.toContain('inputs');
      expect(workflow).toContain("github.ref == 'refs/heads/main'");
    });

    it('la configuración versionada prepara el Scheduler editorial y deja apagadas las publicaciones', () => {
      const resolved = resolveStackConfig(
        (key) =>
          ({
            corsAllowedOrigins: config.corsAllowedOrigins.join(','),
            playlistScheduleEnabled: String(config.playlistScheduleEnabled),
            xPostScheduleEnabled: String(config.xPostScheduleEnabled),
            editorialScheduleEnabled: String(config.editorialScheduleEnabled),
            socialScheduleEnabled: String(config.socialScheduleEnabled),
            socialChannels: config.socialChannels.join(','),
          })[key],
        {},
      );
      // Producción solo acepta el dominio público del frontend y el anterior, que redirige al nuevo.
      expect(resolved.corsAllowedOrigins).toEqual([
        'https://daywave.club',
        'https://daywave.matiasgaleano.dev',
      ]);
      // Activarlas es una decisión explícita (cambio revisado en este archivo), no un default.
      expect(config).not.toHaveProperty('scheduleEnabled');
      expect(config.playlistScheduleEnabled).toBe(true);
      expect(config.xPostScheduleEnabled).toBe(false);
      // El Scheduler solo invoca la Lambda. El interruptor del tick controla el trabajo editorial.
      expect(config.editorialScheduleEnabled).toBe(true);
      expect(resolved.editorialScheduleEnabled).toBe(true);
      // Distribución en Meta: los tres canales; X sigue manual.
      expect(config.socialScheduleEnabled).toBe(true);
      expect(config.socialChannels).toEqual(['instagram', 'threads', 'facebook']);
      expect(resolved.socialScheduleEnabled).toBe(true);
      expect(resolved.socialChannels).toEqual(['instagram', 'threads', 'facebook']);
    });

    it('lee CORS y Schedulers del archivo y los pasa a CDK como contexto', () => {
      expect(workflow).toContain('config=deploy/production.json');
      expect(workflow).not.toContain('scheduleEnabled=');
      expect(workflow).not.toContain('tracks365-daily-track');
      expect(workflow).toContain('-c "playlistScheduleEnabled=$PLAYLIST_SCHEDULE_ENABLED_INPUT"');
      expect(workflow).toContain('-c "xPostScheduleEnabled=$X_POST_SCHEDULE_ENABLED_INPUT"');
      expect(workflow).toContain('-c "editorialScheduleEnabled=$EDITORIAL_SCHEDULE_ENABLED_INPUT"');
      expect(workflow).toContain('-c "socialScheduleEnabled=$SOCIAL_SCHEDULE_ENABLED_INPUT"');
      expect(workflow).toContain('-c "socialChannels=$SOCIAL_CHANNELS_INPUT"');
      expect(workflow).toContain('SOCIAL_CHANNELS');
      expect(workflow).toContain('"tracks365-editorial-tick"');
      expect(workflow).toContain('"tracks365-social"');
      expect(workflow).toContain('no coincide con socialScheduleEnabled');
      expect(workflow).toContain('== 4 ]]');
      expect(workflow).toContain(
        'npx cdk synth Tracks365ApiStack "${schedule_context[@]}" --quiet --no-lookups',
      );
      expect(workflow).toContain(
        'unset PLAYLIST_SCHEDULE_ENABLED PLAYLIST_SYNC_TIME_UTC X_POST_SCHEDULE_ENABLED EDITORIAL_SCHEDULE_ENABLED SOCIAL_SCHEDULE_ENABLED',
      );
      // El estado se verifica antes de crear el change set, y el deploy reutiliza el ensamblado verificado.
      const read = workflow.indexOf('config=deploy/production.json');
      const synth = workflow.indexOf('npx cdk synth Tracks365ApiStack');
      const check = workflow.indexOf('no coincide con playlistScheduleEnabled');
      const deploy = workflow.indexOf('npx cdk deploy Tracks365ApiStack --app cdk.out');
      expect(read).toBeGreaterThan(-1);
      expect(synth).toBeGreaterThan(read);
      expect(check).toBeGreaterThan(synth);
      expect(deploy).toBeGreaterThan(check);
    });

    it('un plan sin cambios termina en verde y no ejecuta nada', () => {
      expect(workflow).toContain('echo "noop=true" >> "$GITHUB_OUTPUT"');
      expect(workflow).toContain(
        "if: github.ref == 'refs/heads/main' && needs.plan.outputs.noop == 'false'",
      );
    });

    it('publica la release solo después de ejecutar el change set y sin pisar una existente', () => {
      const release = workflow.slice(workflow.indexOf('\n  release:'));
      expect(release).toContain('needs: [plan, deploy]');
      expect(release).toContain("needs.deploy.result == 'success'");
      expect(release).toContain("needs.plan.outputs.noop == 'true'");
      expect(release).toContain('contents: write');
      expect(release).toContain('uses: ./.github/workflows/release.yml');
      const publish = readFileSync(
        new URL('../../.github/workflows/release.yml', import.meta.url),
        'utf8',
      );
      // La decisión de no pisar una release existente la toma scripts/release.mjs.
      expect(publish).toContain('node scripts/release.mjs plan');
      expect(publish).toContain('--target "$GITHUB_SHA"');
    });
  });

  describe('canales de distribución en Meta (sesión 10)', () => {
    it('acepta solo instagram, threads y facebook, sin repetidos y en orden fijo', () => {
      const config = resolveStackConfig(
        (key) => (key === 'socialChannels' ? 'facebook,instagram,facebook' : undefined),
        {},
      );
      expect(config.socialChannels).toEqual(['instagram', 'facebook']);
    });

    it('rechaza X y cualquier canal desconocido: X no se habilita por esta vía', () => {
      for (const raw of ['x', 'instagram,x', 'tiktok', 'Instagram']) {
        expect(() =>
          resolveStackConfig((key) => (key === 'socialChannels' ? raw : undefined), {}),
        ).toThrow(/social channel/);
      }
    });

    it('vacío o ausente es ningún canal', () => {
      expect(resolveStackConfig(() => undefined, {}).socialChannels).toEqual([]);
      expect(
        resolveStackConfig((key) => (key === 'socialChannels' ? ' ' : undefined), {})
          .socialChannels,
      ).toEqual([]);
    });
  });
});
