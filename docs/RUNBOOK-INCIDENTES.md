# Runbook de incidentes — AGENVA (C18, SPEC-f02-c18 v1.1.0)

> Fonte: SPEC-f02-c18-observabilidade.md §8 (FROZEN, vault `agenva-launch/gold-standard/`).
> Formato: **sintoma → diagnóstico → remédio → comunicação**. Comunicação art.48/LEG-03
> só quando houver comprometimento de dados pessoais (vazamento/perda/exposição);
> os incidentes abaixo são de disponibilidade/operação.
>
> **Monitor**: `/opt/kidev-monitor/agenva-monitor.sh` na VM Oracle (telemetria),
> cron `*/5` (shadow 48h) + digest diário 08:00. Alertas via bot Telegram
> *Kidev Tec · Sentinel* (allowlist Rafael + Ezequias). Sem PII em alertas (D10).
> Estado/cooldowns: `/opt/kidev-monitor/state/`; histórico de probes: `probes.jsonl`.
>
> VM prod (Hostinger, **compartilhada com PIANO**): `ssh root@31.97.159.123`.
> Nenhum comando abaixo escreve em produção, exceto onde marcado.

## INC-01 — API DOWN (probe externo 3× falha)

- **Sintoma**: 🚨 `API DOWN — probe externo falhou Nx (code=...)`
- **Causa provável**: app travada, Caddy, DNS
- **Diagnóstico**: `curl -v https://api-agenva.kidev.tec.br/health?cb=$RANDOM`;
  `ssh root@31.97.159.123 'docker ps --filter name=agenva-api; docker logs --since 15m agenva-api'`
- **Remédio**: `docker restart agenva-api` (restart policy cobre exit; unhealthy não auto-restart);
  se Caddy: checar vhost (`docker logs caddy`)
- **Prevenção**: digest diário evidencia downtime para pós-mortem

## INC-02 — VM HOSTINGER INDISPONÍVEL (SSH E probe falham juntos)

- **Sintoma**: 🚨 `VM HOSTINGER INDISPONÍVEL`
- **Causa provável**: VM fora, rede, provedor
- **Diagnóstico**: `ping 31.97.159.123`; painel Hostinger; `ssh root@31.97.159.123 'uptime'`
- **Remédio**: reiniciar VM pelo painel; containers sobem sozinhos (restart unless-stopped)
- **Nota**: afeta PIANO junto (VM compartilhada) — **avisar squad PIANO**

## INC-03 — 5xx SPIKE (≥5 em 15min no access log do vhost)

- **Sintoma**: 🚨 `5xx SPIKE: N respostas 5xx no access log do vhost`
- **Causa provável**: bug em rota, DB, Asaas fora
- **Diagnóstico**: `ssh root@31.97.159.123 'docker exec caddy sh -c "grep -o "\"status\":5[0-9][0-9]" /data/api-agenva-access.log | sort | uniq -c"'; docker logs --since 15m agenva-api`
  (sem onError global: correlacionar com console.error de serviço)
- **Remédio**: fix por rota; se DB: status Supabase; rollback de imagem se deploy recente
- **Prevenção**: SLO-4 mensura; smoke pós-deploy (Onda 0)

## INC-04 — CONTAINER UNHEALTHY / RESTART LOOP

- **Sintoma**: 🚨 `CONTAINER NÃO-HEALTHY: agenva-api = <status> <restarts>`
- **Causa provável**: app sob carga, crash loop
- **Diagnóstico**: `ssh root@31.97.159.123 'docker inspect --format "{{.State.Health.Status}} {{.RestartCount}}" agenva-api; docker logs --since 1h agenva-api 2>&1 | tail -50'`
- **Remédio**: identificar crash no log; rollback de imagem
- **Nota**: HEALTHCHECK interno (30s) dá o sinal que o probe externo não dá (par do INC-01)

## INC-05 — WEBHOOK ASAAS PARADO

- **Sintoma**: 🚨 `WEBHOOK ASAAS/RECON: billing-daily com failed=N` (ou e-mail Asaas "fila pausada")
- **Causa provável**: fila pausada (15 falhas consecutivas), integração desligada, token rotacionado
- **Diagnóstico**: painel Asaas → Menu do Usuário → Integrações → **Logs de Webhooks**
  (payload/HTTP/tentativas, guarda 14d); `ssh root@31.97.159.123 'docker logs --since 7d agenva-api 2>&1 | grep webhook-asaas | tail'`
- **Remédio**: reativar fila no painel Asaas; **re-executar billing-daily** (idempotente — replay
  dos eventos ≤24h): `ssh root@31.97.159.123 '/opt/services/api-agenva/scripts/cobranca-agenva.sh'`;
  conferir `ASAAS_WEBHOOK_TOKEN`
- **Prevenção**: recon diária (SLO-6) é rede de segurança oficial; event-table fica na F03

## INC-06 — BACKUP FALHOU (C17)

- **Sintoma**: 🚨 `BACKUP CRÍTICO: dump agenva-pg ausente ou >48h` / `BACKUP WARN`
- **Causa provável**: cron morto, disco cheio (INC-07), pg_dump/offsite scp falhou
- **Diagnóstico**: `ssh root@31.97.159.123 'ls -lt /opt/backups/agenva/ | head; tail -30 /var/log/backup-agenva-pg.log; crontab -l | grep backup-agenva; df -h /'`
- **Remédio**: re-executar `/bin/bash /opt/backup-agenva-pg.sh` à mão (pg_dump é read-only —
  seguro re-rodar); validar com `pg_restore --list` (≥30 TABLE DATA)
- **Referência**: `docs/BACKUP.md` (PR #115)

## INC-07 — DISCO ≥80% (**condição pré-existente: ~96% desde 09/12**)

- **Sintoma**: 🚨 `DISCO CRÍTICO: 96% em /` — **alerta verdadeiro, não falso positivo**
- **Causa provável**: consumidor real apontado pelo C17: `/opt/caddy/config/piano-os` (12G,
  partilha PIANO); docker json-file sem rotação; logs Caddy
- **Diagnóstico**: `ssh root@31.97.159.123 'df -h /; du -sh /opt/caddy/config/piano-os /var/lib/docker/containers/* | sort -h | tail'`
- **Remédio**: limpar logs antigos; rotação do container (via PR compose); poda de
  `/opt/caddy/config/piano-os` é **decisão do squad PIANO** — coordenar, nunca apagar às cegas
- **Nota**: disco já esteve 100% em 09/12 (C17 liberou 2,4G com prune); cooldown do alerta = 24h

## INC-08 — CRON INTERNO MORTO (billing-daily >26h; reminders >35min)

- **Sintoma**: 🚨 `CRON INTERNO MORTO: billing-daily/lembretes sem log novo`
- **Causa provável**: crontab removido, `INTERNAL_KEY` unset (503 fail-closed), rota quebrada
- **Diagnóstico**: `ssh root@31.97.159.123 'tail /var/log/cobranca-agenva.log /opt/services/api-agenva/logs/lembretes-agenva.log; crontab -l; docker logs --since 2h agenva-api 2>&1 | grep -E "billing|reminder"'`
- **Remédio**: acertar crontab/`.env`; testar 1 chamada manual com x-internal-key
  (`/opt/services/api-agenva/scripts/cobranca-agenva.sh` loga código HTTP)
- **Nota**: `INTERNAL_KEY` errado no deploy mata os crons **em silêncio** (503)

## INC-09 — CERTIFICADO TLS EXPIRANDO (warn ≤15d · crit ≤7d)

- **Sintoma**: 🚨 `CERTIFICADO CRÍTICO/EXPIRANDO: <host> em Nd`
- **Causa provável**: renovação ACME do Caddy travada (portas 80/443, DNS, rate-limit ACME)
- **Diagnóstico**: `echo | openssl s_client -connect api-agenva.kidev.tec.br:443 2>/dev/null | openssl x509 -noout -dates`;
  logs ACME: `ssh root@31.97.159.123 'docker logs --since 7d caddy 2>&1 | grep -iE "acme|certificate" | tail'`;
  portas/DNS: `nc -zv 31.97.159.123 80`; `dig api-agenva.kidev.tec.br`
- **Remédio**: Caddy renova sozinho ~30d antes — destravar 80/443/DNS e reload do Caddy;
  se expirou: reemitir e validar com o probe do monitor (5/5min)
- **Nota**: hosts vigiados: `api-agenva.kidev.tec.br` e `api-agenva.agenva.app.br`

## Operação do monitor

| Ação | Comando (na VM Oracle) |
|---|---|
| Ciclo manual | `/opt/kidev-monitor/agenva-monitor.sh` |
| Teste de caos (disco) | `/opt/kidev-monitor/agenva-monitor.sh --force-disk` |
| Selftest (Telegram) | `/opt/kidev-monitor/agenva-monitor.sh --selftest` |
| Digest manual | `/opt/kidev-monitor/agenva-monitor.sh --digest` |
| Logs | `tail /opt/kidev-monitor/monitor.log` · `probes.jsonl` · `shadow.log` |
| Ativar alertas live | remover `AGENVA_MONITOR_SHADOW=1` da linha `*/5` do crontab (após 48h shadow limpas) |

**SLOs vigiados** (SPEC §7, provisórios até baseline de 30d): SLO-1 disponibilidade ≥99%,
SLO-2 detecção ≤5min, SLO-3 p95 <800ms, SLO-4 5xx <1%, SLO-6 recon ≤24h, SLO-7 disco <80%,
SLO-8 cert >15d, SLO-9 backup ≤26h.
