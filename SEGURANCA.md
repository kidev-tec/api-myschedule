# SEGURANCA — API AGENVA (api-myschedule)

Registro das medidas de segurança operacionais e de código. Data de criação: 2026-12-09 (C17/GAP-f02).

## Backup e recuperação (C17 — instalado e provado 2026-12-09)

- `pg_dump -Fc` diário do Postgres de produção (Supabase 17.6), agendado por cron na VPS às 04:30, com log em `/var/log/backup-agenva-pg.log`.
- Retenção: 7 diários + 4 semanais; redundância offsite (scp best-effort para host de backups).
- **Prova de restauração executada** (restore num banco scratch na própria VPS, contagens conferidas contra o prod, `/health` 200 sem downtime). Procedimento completo: ver [docs/BACKUP.md](docs/BACKUP.md).

## Princípios vigentes

- RLS fail-closed (`ENABLE`+`FORCE`, zero policies) em todas as tabelas; a API usa superuser, qualquer outro acesso vê zero linhas.
- Acesso à VPS de produção apenas via SSH root; segredos apenas em `/opt/services/api-agenva/.env` (nunca em commit/chat).
- Backup sem prova de restauração não é compliance (F02 exige evidência executável) — repetir a prova mensalmente.
