# SEGURANCA — Runbook de segredos (RF-S11, SPEC-seguranca-lgpd v1.0.0)

Política de segredos da API (api-myschedule): quem guarda o quê, quando
rotacionar e como redeployar. **Gatilho geral**: qualquer segredo que apareça
em transcript de IA, log, PR, screenshot ou dump = rotacionar NA HORA —
"parece inofensivo" não existe.

## Regras base

- Valores de `.env` nunca são lidos/impressos por agentes ou pessoas em
  código/log — só NOMES de chave (exceção única: `google-services.json`,
  Firebase API key de cliente, pública por design e restrita).
- Pre-commit: `gitleaks protect --staged --redact` (bloqueia commit com
  segredo no diff). CI: `gitleaks detect --redact` no histórico completo.
- Instalação local do gitleaks (dev): binário em `~/.local/bin`,
  v8.30.1 (https://github.com/gitleaks/gitleaks/releases). CI instala o
  binário da mesma release no job `Secret Scan (gitleaks)`.
- Falso positivo confirmado → `.gitleaksignore` (com justificativa).
  Segredo real → rotacionar (abaixo), NUNCA ignorar.

## Runbook por segredo

| Segredo | Onde vive | Gatilho de rotação | Como rotacionar | Redeploy |
|---|---|---|---|---|
| `GCAL_ENC_KEY` | `.env` VM (compose) | exposto OU troca de quem tem acesso | gerar nova (`openssl rand -base64 32`), RE-CRIPTOGRAFAR os `gcal_refresh_token` existentes com a chave NOVA antes do swap (senão todos os OAuth quebram), atualizar `.env` staging→prod | `docker compose up -d` (api) na VM; sem a chave em prod as rotas `/v1/gcal/*` respondem 503 (fail-closed RF-S7) |
| `ASAAS_API_KEY` | `.env` VM | exposto; demissão/revogação de acesso | painel Asaas → Integrações → revogar e gerar nova; atualizar `.env` | redeploy api (compose restart). Sem a chave o checkout responde 503 (fail-closed) |
| `ASAAS_SUBACCOUNT_ENC_KEY` | `.env` VM | exposto | gerar nova; subcontas (`asaas_sub_api_key_enc`) precisam ser re-cifradas com a nova chave — coordenar com janela de manutenção | idem |
| `FIREBASE_SERVICE_ACCOUNT_B64` | `.env` VM | exposto | Google Cloud Console → IAM/Service Accounts → revogar a key atual, gerar nova, baixar JSON, `base64 -w0` e atualizar `.env` | redeploy api. Key antiga revogada = inválida na hora |
| `INTERNAL_KEY` | `.env` VM | exposto; rotação semestral (barata) | gerar nova (`openssl rand -hex 32`), atualizar `.env` e os consumidores internos (updater/version.json se aplicável) | redeploy api |
| `IP_HASH_SALT` | `.env` VM | exposto | gerar novo (`openssl rand -hex 16`); atenção: trocar o salt invalida a correlação dos hashes antigos do `admin_audit_log` (one-way por design) — não exige conversão, só documentar a troca | redeploy api |
| `RESEND_API_KEY` | `.env` VM | exposto; apareceu em log de e-mail | painel Resend → revogar/gerar; atualizar `.env` | redeploy api (sem a chave e-mail vira log-only) |
| `POSTGRES_PASSWORD` (Supabase + staging) | `.env` VM / Supabase | exposto | resetar senha no Supabase (e staging compose), atualizar `DATABASE_URL`/`POSTGRES_PASSWORD*` | redeploy api; sem migrations pendentes |

## Procedimento de redeploy (VM Hostinger 31.97.159.123)

1. Atualizar `.env` no diretório do compose na VM (só nomes auditados, valores via SSH).
2. `docker compose -f docker-compose.staging.yml up -d api` (ou o compose de prod).
3. Smoke: `curl -s https://api-agenva.kidev.tec.br/health` → `{"ok":true}`.
4. Se `GCAL_ENC_KEY`: confirmar `/v1/gcal/auth-url` não responde 503 (RF-S7).

## Dump prévio (obrigatório antes de migrations one-way)

Migrations RF-S1 (drop cpf) e conversão RF-S2 (`scripts/hash-audit-ips.mjs`)
exigem dump do dia antes (cron PLAN-devops §6). Conversão:
`set -a && source .env && set +a && node scripts/hash-audit-ips.mjs`
(staging primeiro; irreversível).
