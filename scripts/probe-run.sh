#!/usr/bin/env bash
# Ejecuta `editorial.ts probe table` en GitHub Actions sin perder el informe ni el diagnóstico.
#   probe-run.sh --s3 s3://bucket/prefijo   guarda <prefijo>.json y <prefijo>.stderr.txt en S3 (privado)
#   probe-run.sh --log                      sin S3: la matriz va al resumen; el stderr, solo redactado
# Sin `set -e` a propósito: el código de la sonda se captura y se informa; nunca aborta el paso.
# Código de salida (primero el que aplique): el de la sonda si no es 0; 74 si no se pudo guardar el
# informe; 65 si el informe falta o está incompleto. 0 solo si la sonda terminó bien y el informe
# es válido y quedó guardado. El stderr nunca va al log público en modo --s3; en --log se redacta
# y se acota a 30 líneas (también la salida estándar si no es un informe válido).
set -uo pipefail
umask 077

mode=${1:-}
target=${2:-}
case "$mode" in
  --s3) [[ "$target" == s3://* ]] || { echo "Falta el destino s3://" >&2; exit 2; } ;;
  --log) ;;
  *) echo "Uso: probe-run.sh --s3 s3://bucket/prefijo | --log" >&2; exit 2 ;;
esac

work=$(mktemp -d) || exit 2
trap 'rm -rf "$work"' EXIT
out="$work/matriz.json"
err="$work/stderr.txt"
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
aws_bin=${AWS_BIN:-aws}

# PROBE_CMD solo existe para las pruebas locales; los workflows no la definen.
if [[ -n "${PROBE_CMD:-}" ]]; then
  # shellcheck disable=SC2086
  $PROBE_CMD > "$out" 2> "$err"
else
  node scripts/editorial.ts probe table > "$out" 2> "$err"
fi
probe_code=$?
[[ -e "$out" ]] || : > "$out"
[[ -e "$err" ]] || : > "$err"

# Informe válido: JSON con versión, resultados y un resumen cuya suma coincide con los resultados.
report=missing
if [[ -s "$out" ]]; then
  if jq -e '.version == 1 and (.results | type == "array" and length > 0)
            and (all(.results[]; type == "object"
                 and (.verdict | IN("authorized", "denied", "inconclusive", "unexpected-success"))))
            and .summary == (reduce .results[] as $r
                 ({"authorized": 0, "denied": 0, "inconclusive": 0, "unexpected-success": 0};
                  .[$r.verdict] += 1))' "$out" > /dev/null 2>&1; then
    report=valid
  else
    report=incomplete
  fi
fi

store=skipped
if [[ "$mode" == --s3 ]]; then
  store=ok
  failed_files=
  for pair in "$out|$target.json|application/json" "$err|$target.stderr.txt|text/plain"; do
    IFS='|' read -r src dest type <<< "$pair"
    if ! "$aws_bin" s3 cp --only-show-errors --sse AES256 --content-type "$type" "$src" "$dest" > /dev/null 2>&1; then
      store=failed
      failed_files="$failed_files ${dest##*/}"
    fi
  done
fi

{
  echo "### probe table"
  echo "- código de la sonda: $probe_code"
  echo "- informe: $report"
  echo "- almacenamiento: $store${failed_files:+ (falló:$failed_files)}"
  echo "- tamaño del stderr: $(wc -c < "$err") bytes (no se publica)"
  if [[ "$report" == valid ]]; then
    jq -r '.summary | to_entries[] | "- \(.key): \(.value)"' "$out"
    jq -r '.results[] | select(.verdict == "authorized") | "- autorizado: \(.operation) \(.partition)"' "$out"
    jq -r '.results[] | select(.verdict == "inconclusive" or .verdict == "unexpected-success")
           | "- \(.verdict): \(.operation) \(.partition) (\(.evidence))"' "$out"
  fi
  [[ "$mode" == --s3 ]] && echo "- informe y diagnóstico en S3: ${target#s3://}.json y .stderr.txt"
} | tee -a "$summary"

redact() {
  head -n 30 | cut -c1-300 \
    | sed -E 's#arn:aws[a-z-]*:[^[:space:]"]+#<arn>#g; s#\b(AKIA|ASIA)[A-Z0-9]{16}\b#<clave>#g; s#[0-9]{12}#<cuenta>#g; s#[A-Za-z0-9+/=_-]{32,}#<largo>#g'
}

if [[ "$mode" == --log ]]; then
  # Sin S3 (el rol no tiene dónde guardar): la matriz solo lleva operaciones, particiones y
  # veredictos; el stderr se redacta (ARN, cuentas, secretos largos) y se acota.
  # El CLI escribe sus errores en stdout: solo un informe válido se imprime tal cual.
  if [[ "$report" == valid ]]; then
    echo "::group::matriz"; cat "$out"; echo; echo "::endgroup::"
  elif [[ -s "$out" ]]; then
    echo "::group::salida no válida, redactada (máx. 30 líneas)"; redact < "$out"; echo "::endgroup::"
  fi
  if [[ -s "$err" ]]; then
    echo "::group::stderr redactado (máx. 30 líneas)"; redact < "$err"; echo "::endgroup::"
  fi
fi

if [[ $probe_code -ne 0 ]]; then
  echo "::error::La sonda terminó con código $probe_code (informe: $report, almacenamiento: $store)"
fi
if [[ "$store" == failed ]]; then
  echo "::error::No se pudo guardar el informe en S3; no es un fallo de la sonda"
fi
if [[ $probe_code -eq 0 && "$report" != valid ]]; then
  echo "::error::La sonda terminó con código 0 pero el informe está $report"
fi

[[ $probe_code -ne 0 ]] && exit "$probe_code"
[[ "$store" == failed ]] && exit 74
[[ "$report" != valid ]] && exit 65
exit 0
