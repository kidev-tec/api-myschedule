#!/usr/bin/env bash
# agenva-monitor.sh — Monitor de detecção de incidentes AGENVA (SPEC-f02-c18, FROZEN v1.1.0)
# Roda na VM de telemetria (Oracle), */5min via cron. READ-ONLY contra a Hostinger (D12).
# Sem PII em alertas/logs (D10): só contagens, códigos HTTP, hosts, timestamps.
# Alertas via bot Telegram kidev (token NUNCA em log/commit — lido de arquivo/env).
#
# Uso:
#   agenva-monitor.sh                — ciclo normal de checks + alertas
#   agenva-monitor.sh --digest       — digest diário (cron 08:00)
#   agenva-monitor.sh --selftest     — envia mensagem de teste e sai
#   agenva-monitor.sh --force-disk   — simula disco crítico (teste de caos/dry-run)
#
# Env (opcional, overrides):
#   AGENVA_BOT_TOKEN  — token do bot (default: /opt/kidev-alertas/bot_token)
#   AGENVA_BOT_CHAT   — chat id destino (default: 1947202858)
#   AGENVA_SSH_HOST   — host SSH de prod (default: root@31.97.159.123)
set -u

HEALTH_URL="https://api-agenva.kidev.tec.br/health"
TLS_HOSTS="api-agenva.kidev.tec.br api-agenva.agenva.app.br"
SSH_TARGET="${AGENVA_SSH_HOST:-root@31.97.159.123}"
BASE_DIR="${AGENVA_MONITOR_DIR:-/opt/kidev-monitor}"
STATE_DIR="$BASE_DIR/state"
PROBE_LOG="$BASE_DIR/probes.jsonl"
BOT_TOKEN_FILE="${AGENVA_BOT_TOKEN_FILE:-/opt/kidev-alertas/bot_token}"
BOT_CHAT="${AGENVA_BOT_CHAT:-1947202858}"
COOLDOWN_DEFAULT=1800   # 30min (D2)
COOLDOWN_DISK=86400     # 24h: disco ~96% é condição pré-existente INC-07 (remediação = card próprio)

# Thresholds SLO (SPEC §7)
TS_MAX_AGE=120           # /health ts fresco ≤ 2min (SLO-1)
TLS_WARN=15; TLS_CRIT=7  # SLO-8
DISK_WARN=80; DISK_CRIT=90  # SLO-7
BACKUP_WARN=93600; BACKUP_CRIT=172800  # 26h/48h — SLO-9
BILLING_MAX_AGE=93600    # 26h — SLO-6
REMINDERS_MAX_AGE=2100   # 35min — INC-08
ERR_1H_MAX=10            # console.error >10/1h — SPEC §7 nota
SPIKE_5XX=5              # ≥5 5xx em 15min — SLO-4

mkdir -p "$STATE_DIR"

# Modo shadow (PLAN T3): 48h calibrando thresholds antes de alertas live.
# AGENVA_MONITOR_SHADOW=1 suprime envio de ALERTAS (registra em shadow.log);
# digest (liveness) e --selftest/--force-disk continuam enviando.
SHADOW="${AGENVA_MONITOR_SHADOW:-0}"

send_telegram() { # $1=msg ; prefixo evita shell-injection via conteúdo
  local msg="$1" token
  if [ "$SHADOW" = "1" ] && [ "$MODE" = "run" ]; then
    echo "$(date -Is) SHADOW(suprimido): ${msg:0:120}" >> "$BASE_DIR/shadow.log"
    return 0
  fi
  token="${AGENVA_BOT_TOKEN:-$(cat "$BOT_TOKEN_FILE" 2>/dev/null)}"
  [ -z "$token" ] && { echo "$(date -Is) SEM-TOKEN: alerta não enviado" >&2; return 1; }
  curl -sS -m 15 -X POST "https://api.telegram.org/bot${token}/sendMessage" \
    -d chat_id="$BOT_CHAT" -d text="$msg" >/dev/null
}

alert() { # $1=key(cooldown) $2=cooldown_s $3=mensagem ; envia se fora do cooldown, registra recuperação
  local key="$1" cd="$2" msg="$3" now sf
  sf="$STATE_DIR/${key}.fail"
  now=$(date +%s)
  if [ "$msg" = "OK" ]; then
    if [ -f "$sf" ]; then rm -f "$sf"; send_telegram "✅ AGENVA [RECUPERADO] ${key} — $(date -Is)"; fi
    return
  fi
  local last=0
  [ -f "$sf" ] && last=$(cat "$sf")
  if [ $((now - last)) -ge "$cd" ]; then
    echo "$now" > "$sf"
    send_telegram "🚨 AGENVA [${key}] ${msg} — $(date -Is)"
  else
    echo "$now" > "$sf" # renova falha (continua em estado de falha), cooldown respeitado
  fi
}

now_iso=$(date -Is)
MODE="run"; [ "${1:-}" = "--digest" ] && MODE="digest"
[ "${1:-}" = "--selftest" ] && MODE="selftest"
[ "${1:-}" = "--force-disk" ] && MODE="force-disk"

if [ "$MODE" = "selftest" ]; then
  send_telegram "🧪 AGENVA monitor: mensagem de TESTE ($(date -Is)). Script instalado em $BASE_DIR (C18, SPEC-f02-c18 v1.1.0)." \
    && echo "$(date -Is) selftest enviado para chat $BOT_CHAT" \
    || echo "$(date -Is) selftest FALHOU" >&2
  exit $?
fi

# ---------- check 1: probe externo /health (SLO-1/2/3) ----------
cb=$(date +%s)
metrics=$(curl -sS -m 12 -o /tmp/agenva-health.json -w '%{http_code} %{time_total}' \
  "${HEALTH_URL}?cb=${cb}" 2>/dev/null) || metrics="000 12.000"
code=$(echo "$metrics" | awk '{print $1}'); ttotal=$(echo "$metrics" | awk '{print $2}')
ts_ok=0; body_ok=0; ts_val=""
if [ "$code" = "200" ]; then
  ts_val=$(grep -oE '"ts":"[^"]+"' /tmp/agenva-health.json 2>/dev/null | head -1 | cut -d'"' -f4)
  body_ok=$(grep -c '"ok":true' /tmp/agenva-health.json 2>/dev/null || true)
  if [ -n "$ts_val" ]; then
    ts_epoch=$(date -u -d "$ts_val" +%s 2>/dev/null || echo 0)
    [ $(( $(date +%s) - ts_epoch )) -le "$TS_MAX_AGE" ] && ts_ok=1
  fi
fi
probe_ok=$(( code == 200 && body_ok == 1 && ts_ok == 1 ? 1 : 0 ))
echo "{\"t\":\"$(date -Is)\",\"ok\":$probe_ok,\"code\":$code,\"tt\":$ttotal,\"ts\":$probe_ok}" >> "$PROBE_LOG"

# falha do probe: 3 consecutivas → INC-01 (contador em state)
pf="$STATE_DIR/probe.failcount"; pcount=0
[ "$probe_ok" = "1" ] && { [ -f "$pf" ] && rm -f "$pf"; : ; } || { [ -f "$pf" ] && pcount=$(cat "$pf"); pcount=$((pcount+1)); echo "$pcount" > "$pf"; }
if [ "$pcount" -ge 3 ]; then
  alert "INC-01-api-down" "$COOLDOWN_DEFAULT" "API DOWN — probe externo falhou ${pcount}x (code=${code}) — INC-01: curl -v ${HEALTH_URL}?cb=\$RANDOM; ssh ${SSH_TARGET} 'docker ps --filter name=agenva-api; docker logs --since 15m agenva-api'"
else
  alert "INC-01-api-down" "$COOLDOWN_DEFAULT" "OK"
fi

# ---------- check 2: certificados TLS (SLO-8 / INC-09) ----------
for h in $TLS_HOSTS; do
  enddate=$(echo | openssl s_client -connect "$h:443" -servername "$h" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  days=999
  [ -n "$enddate" ] && days=$(( ( $(date -u -d "$enddate" +%s) - $(date +%s) ) / 86400 ))
  if [ "$days" -le "$TLS_CRIT" ]; then
    alert "INC-09-cert-$h" "$COOLDOWN_DEFAULT" "CERTIFICADO CRÍTICO: $h expira em ${days}d (≤${TLS_CRIT}d) — INC-09: openssl s_client; logs ACME do Caddy (docker logs caddy | grep -i acme)"
  elif [ "$days" -le "$TLS_WARN" ]; then
    alert "INC-09-cert-$h" 86400 "CERTIFICADO EXPIRANDO: $h em ${days}d — INC-09 (renovação ACME do Caddy deve ocorrer ~30d antes)"
  else
    alert "INC-09-cert-$h" 86400 "OK"
  fi
done

# ---------- checks 3+: sinais locais via SSH (SÓ LEITURA, D12) ----------
sshout=$(ssh -o ConnectTimeout=15 -o BatchMode=yes "$SSH_TARGET" '
  echo "inspect=$(docker inspect --format "{{.State.Health.Status}} {{.RestartCount}}" agenva-api 2>&1)"
  echo "df=$(df -P / | awk "NR==2{gsub(\"%\",\"\");print \$5}")"
  echo "backup=$(find /opt/backups/agenva -name "agenva-pg-*.dump" -mmin -2680 2>/dev/null | wc -l)"
  echo "backup_mtime=$(find /opt/backups/agenva -name "agenva-pg-*.dump" -printf "%T@\\n" 2>/dev/null | cut -d. -f1 | sort -n | tail -1)"
  echo "billing_age=$(( $(date +%s) - $(stat -c %Y /var/log/cobranca-agenva.log 2>/dev/null || echo 0) ))"
  echo "billing_failed=$(tail -4 /var/log/cobranca-agenva.log 2>/dev/null | grep -o "\"failed\":[0-9]*" | tail -1 | cut -d: -f2)"
  echo "reminders_age=$(( $(date +%s) - $(stat -c %Y /opt/services/api-agenva/logs/lembretes-agenva.log 2>/dev/null || echo 0) ))"
  echo "5xx15=$(docker exec caddy sh -c "tail -3000 /data/api-agenva-access.log 2>/dev/null" | grep -o "\"status\":5[0-9][0-9]" | wc -l)"
  echo "err1h=$(docker logs --since 1h agenva-api 2>&1 | grep -ci error)"
  echo "backuplog_err=$(tail -30 /var/log/backup-agenva-pg.log 2>/dev/null | grep -ci "error\|fail")"
' 2>/dev/null) || sshout=""

getval() { echo "$sshout" | grep -m1 "^$1=" | cut -d= -f2-; }

if [ -z "$sshout" ]; then
  if [ "$probe_ok" = "0" ]; then
    alert "INC-02-vm-hostinger" "$COOLDOWN_DEFAULT" "VM HOSTINGER INDISPONÍVEL — SSH E probe falham juntos — INC-02: ping $SSH_TARGET; painel Hostinger (afeta PIANO junto — avisar squad)"
  else
    alert "ssh-only" 3600 "SSH para Hostinger falhou mas /health responde (probe ok) — checar canal SSH Oracle→Hostinger"
  fi
else
  alert "INC-02-vm-hostinger" "$COOLDOWN_DEFAULT" "OK"
  alert "ssh-only" 3600 "OK"

  # INC-04: container unhealthy / restart loop
  inspect=$(getval inspect); rc=$(echo "$inspect" | awk '{print $2}')
  if [ "$(echo "$inspect" | awk '{print $1}')" != "healthy" ]; then
    alert "INC-04-container" "$COOLDOWN_DEFAULT" "CONTAINER NÃO-HEALTHY: agenva-api = ${inspect} — INC-04: docker inspect; docker logs --since 1h agenva-api | tail -50"
  else
    alert "INC-04-container" "$COOLDOWN_DEFAULT" "OK"
  fi

  # SLO-7/INC-07: disco (condição pré-existente ~96%: cooldown 24h p/ não spammar; remediação = card próprio PIANO)
  disk=$(getval df); [ "$MODE" = "force-disk" ] && disk=99
  if [ "${disk:-0}" -ge "$DISK_CRIT" ]; then
    alert "INC-07-disco" "$COOLDOWN_DISK" "DISCO CRÍTICO: ${disk}% em / (≥${DISK_CRIT}%) — condição PRÉ-EXISTENTE (C17 09/12, consumidor /opt/caddy/config/piano-os 12G = PIANO) — INC-07: du -sh /opt/caddy/config/piano-os /var/lib/docker/containers/* | sort -h | tail"
  elif [ "${disk:-0}" -ge "$DISK_WARN" ]; then
    alert "INC-07-disco" "$COOLDOWN_DISK" "DISCO ${disk}% ≥${DISK_WARN}% (warn) — INC-07 (pré-existente documentada; cooldown 24h)"
  else
    alert "INC-07-disco" "$COOLDOWN_DISK" "OK"
  fi

  # SLO-9/INC-06: backup C17
  bmt=$(getval backup_mtime); berr=$(getval backuplog_err)
  bage=$(( $(date +%s) - ${bmt:-0} ))
  if [ "${bmt:-0}" = "" ] || [ "$bage" -gt "$BACKUP_CRIT" ]; then
    alert "INC-06-backup" "$COOLDOWN_DEFAULT" "BACKUP CRÍTICO: dump agenva-pg ausente ou >48h (idade=${bage}s) — INC-06: ls -lt /opt/backups/agenva/; tail -30 /var/log/backup-agenva-pg.log; reexecutar /bin/bash /opt/backup-agenva-pg.sh (idempotente/read-only)"
  elif [ "$bage" -gt "$BACKUP_WARN" ] || [ "${berr:-0}" -gt 0 ]; then
    alert "INC-06-backup" 43200 "BACKUP WARN: dump idade $((bage/3600))h (>26h) ou erro no log (${berr:-0}) — INC-06"
  else
    alert "INC-06-backup" "$COOLDOWN_DEFAULT" "OK"
  fi

  # SLO-6/INC-05: billing-daily (canário de banco+Asaas — D3) e webhook Asaas
  bil_age=$(getval billing_age); bil_failed=$(getval billing_failed)
  if [ "${bil_age:-999999}" -gt "$BILLING_MAX_AGE" ]; then
    alert "INC-08-billing" "$COOLDOWN_DEFAULT" "CRON INTERNO MORTO: billing-daily sem log novo há $((bil_age/3600))h (>26h) — INC-08: tail /var/log/cobranca-agenva.log; crontab -l; INTERNAL_KEY do .env (503 fail-closed)"
  elif [ "${bil_failed:-0}" -gt 0 ]; then
    alert "INC-05-billing-failed" "$COOLDOWN_DEFAULT" "WEBHOOK ASAAS/RECON: billing-daily com failed=${bil_failed} — INC-05: painel Asaas→Integrações→Logs de Webhooks; reexecutar billing-daily (idempotente)"
  else
    alert "INC-08-billing" "$COOLDOWN_DEFAULT" "OK"
    alert "INC-05-billing-failed" "$COOLDOWN_DEFAULT" "OK"
  fi

  # INC-08: reminders 30min
  rem_age=$(getval reminders_age)
  if [ "${rem_age:-999999}" -gt "$REMINDERS_MAX_AGE" ]; then
    alert "INC-08-reminders" "$COOLDOWN_DEFAULT" "CRON INTERNO MORTO: reminders sem log novo há $((rem_age/60))min (>35min) — INC-08: tail /opt/services/api-agenva/logs/lembretes-agenva.log; crontab -l"
  else
    alert "INC-08-reminders" "$COOLDOWN_DEFAULT" "OK"
  fi

  # SLO-4/INC-03: spike de 5xx (proxy: últimas ~3000 linhas do access log do vhost)
  s5xx=$(getval 5xx15)
  if [ "${s5xx:-0}" -ge "$SPIKE_5XX" ]; then
    alert "INC-03-5xx" "$COOLDOWN_DEFAULT" "5xx SPIKE: ${s5xx} respostas 5xx no access log do vhost — INC-03: docker exec caddy grep ' 5xx ' /data/api-agenva-access.log; docker logs --since 15m agenva-api"
  else
    alert "INC-03-5xx" "$COOLDOWN_DEFAULT" "OK"
  fi

  # canário de erros internos (calibrar em shadow — [fcm] é ruído conhecido)
  errh=$(getval err1h)
  if [ "${errh:-0}" -gt "$ERR_1H_MAX" ]; then
    alert "err-interno" 7200 "ERROS INTERNOS: ${errh} linhas de error no docker log em 1h (>10) — correlacionar com console.error de serviço (§3.1 SPEC)"
  else
    alert "err-interno" 7200 "OK"
  fi
fi

# ---------- digest diário (liveness do monitor, D2) ----------
if [ "$MODE" = "digest" ]; then
  day_ago=$(date -d '24 hours ago' +%s)
  total=$(wc -l < "$PROBE_LOG"); ok24=0; tt_all=""
  awk -v since="$day_ago" -F'"' 'NR>0' "$PROBE_LOG" >/dev/null 2>&1
  # resample simples do JSONL de 24h
  python3 - "$PROBE_LOG" <<'EOF' > /tmp/agenva-digest-stats 2>/dev/null
import json,sys,time
now=time.time(); ok=0; tot=0; tts=[]
for line in open(sys.argv[1]):
    try: r=json.loads(line)
    except: continue
    t=time.mktime(time.strptime(r["t"][:19],"%Y-%m-%dT%H:%M:%S"))
    if now-t<=86400:
        tot+=1; ok+=r["ok"]; tts.append(float(r["tt"]))
tts.sort()
p95=tts[int(len(tts)*0.95)] if tts else 0
print(f"{ok} {tot} {p95:.3f}")
EOF
  read ok24 tot24 p95 < /tmp/agenva-digest-stats 2>/dev/null || { ok24=0; tot24=0; p95=0; }
  up="n/a"; [ "${tot24:-0}" -gt 0 ] && up=$(awk "BEGIN{printf \"%.2f%%\", 100*$ok24/$tot24}")
  send_telegram "📊 AGENVA digest $(date +%F): uptime24h=${up} (probes=${tot24:-0}) · p95=${p95:-0}s · disco=${disk:-?}% · backup=$((bage/3600))h · billing failed=${bil_failed:-?} · reminders=$((rem_age/60))min · 5xx=${s5xx:-?} · liveness do monitor ✓ (C18, SPEC-f02-c18 v1.1.0)"
fi

echo "$(date -Is) run completo mode=$MODE probe_ok=$probe_ok code=$code tt=$ttotal"
