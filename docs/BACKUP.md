# Backup e Restauração do PostgreSQL (produção)

> C17 / GAP-f02 (F02: evidência executável). Estado em 2026-12-09: **instalado e provado na VM de produção**.

## Visão geral

| Item | Valor |
|---|---|
| Banco | Supabase PostgreSQL 17.6 (externo à VPS) — API AGENVA prod |
| VPS | `31.97.159.123` (root) — `/opt/services/api-agenva/.env` guarda `DIRECT_URL` |
| Script | `/opt/backup-agenva-pg.sh` (`pg_dump -Fc` via `docker run --rm -i postgres:17-alpine`) |
| Cron (root) | `30 4 * * * /bin/bash /opt/backup-agenva-pg.sh >> /var/log/backup-agenva-pg.log 2>&1` |
| Dumps | `/opt/backups/agenva/agenva-pg-YYYYMMDD-HHMM.dump` (~1 MB, chmod 600) |
| Retenção | 7 diários + 4 semanais (domingo, prefixo `agenva-pg-weekly-`) |
| Redundância | scp best-effort p/ `ubuntu@137.131.142.73:~/backups/agenva-pg/` (mesmo host do backup SQLite) |
| Validação | Toda execução roda `pg_restore --list` e exige ≥ 30 entradas `TABLE DATA`; falha aborta com exit 1 |

O backup é **read-only em produção**: apenas `pg_dump` via connection string; nenhum serviço (Caddy/API/containers) é tocado em runtime.

## Diagnóstico (antes da instalação, 2026-12-09)

- Cron root existia apenas para: backup SQLite do PIANO (03:00 + scp 03:30), lembretes (*/30) e cobrança (08:00) — **nenhum backup do Postgres AGENVA**.
- Únicos dumps AGENVA: 2 manuais ad-hoc de pre-deploy (`backup-pre-2.2.0`, `backup-pre-2.3.0`), sem rotina, sem retenção, sem prova de restauração.
- `pg_dump` não existia no host nem no container da API → solução: imagem docker `postgres:17-alpine` (mesma major version do servidor — versão mais velha daria "server version mismatch").

## Prova de restauração (executada 2026-12-09, evidência no card do board)

Na própria VPS, com dump do dia:

```bash
DUMP=$(ls -t /opt/backups/agenva/agenva-pg-2*.dump | head -1)
docker run -d --name agenva-restore-proof -e POSTGRES_PASSWORD=restore \
  -p 127.0.0.1:5433:5432 postgres:17-alpine
docker exec agenva-restore-proof createdb -U postgres minha_agenda_restore
docker exec -i agenva-restore-proof pg_restore -U postgres \
  -d minha_agenda_restore --no-owner < "$DUMP"
docker exec agenva-restore-proof psql -U postgres -d minha_agenda_restore \
  -tAc "select 'users', count(*) from users union all select 'businesses', count(*) from businesses ..."
```

Contagens comparadas linha a linha com o prod (read-only, mesmo comando via `DIRECT_URL`):

| tabela | prod | restaurado |
|---|---|---|
| users | 18 | 18 |
| businesses | 16 | 16 |
| appointments | 63 | 63 |
| clients | 33 | 33 |
| services | 75 | 75 |
| transactions | 4 | 4 |

`/health` da API: **HTTP 200** antes e depois (zero downtime).

**Nota sobre warnings do pg_restore**: ~370 "errors ignored" são todos `role "anon"/"service_role"/"supabase_admin"... does not exist` — `ALTER OWNER`/GRANT para roles gerenciadas do Supabase que não existem num container vanilla. Dados e DDL restauram íntegros (contagens batem). Se quiser restauração silenciosa, pre-criar as roles ou restaurar com `--no-owner --no-privileges`.

## Restaurar em caso real de desastre

1. Ter `DIRECT_URL` (em `/opt/services/api-agenva/.env` da VPS) do banco alvo — **bancos dev/prod são separados; nunca restaurar dump de prod em dev**.
2. Dump mais recente: `ls -t /opt/backups/agenva/agenva-pg-2*.dump | head -1` (fallback offsite: `~/backups/agenva-pg/` em `137.131.142.73`).
3. Pré-checar o dump: `docker run --rm -i postgres:17-alpine pg_restore --list < dump | grep -c 'TABLE DATA'` (≥ 30).
4. Restaurar: `pg_restore -d "$DIRECT_URL" --no-owner < dump` (ou via container conforme acima).
5. Rerun de migrations idempotente: `cd /opt/services/api-agenva && set -a && . ./.env && set +a && node scripts/run-migrations.mjs`.
6. Provar: `/health` 200 + smoke de contagens nas tabelas-chave.

## Operação

- Log: `/var/log/backup-agenva-pg.log` (uma linha por estágio; erros abortam com exit ≠ 0 e aparecem no log).
- Conferir saúde: `grep -h 'concluído' /var/log/backup-agenva-pg.log | tail -5` e `ls -la /opt/backups/agenva/`.
- Falha de offsite NÃO derruba o backup local (best-effort, logado).
- Recomendação: repetir a prova de restauração mensalmente (mesmo procedimento acima).
