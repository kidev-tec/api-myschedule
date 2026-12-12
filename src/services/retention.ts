/**
 * 0044 — Retenção (SPEC-retencao v1.0.0, RF-R2): triggers de trial,
 * inatividade e churn. Chamado no final do billing-daily (ADR-R2).
 *
 * Idempotência: retention_notices PK (business_id, kind, ref, step),
 * insert onConflictDoNothing ANTES de enviar (padrão billing_notices).
 * E-mail/push best-effort (nunca lança); a central in-app (notify) grava sempre.
 * Copy congelada no SPEC §5.
 */
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { getDb } from "../db/connection.js";
import { businesses, retentionNotices, users } from "../db/schema.js";
import { emailPrefToken } from "../domain/email-pref-token.js";
import { brDate } from "../domain/pricing.js";
import { daysLeft, SUBSCRIPTION_URL } from "./billing-notices.js";
import { sendEmail } from "./email.js";
import { notify } from "./notify.js";

export type RetentionCount = { trial: number; inactive: number; churn: number };

/** Onde a API responde (o link de unsubscribe precisa ser absoluto). */
export const API_ORIGIN = "https://api-agenva.kidev.tec.br";

const WHATSAPP = "https://wa.me/559892093812";

const TRIAL_STEPS = [3, 1, -1] as const;
const INACTIVE_STEPS = [7, 14, 30] as const;

function escapeHtml(text: string) {
	return text.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Copy congelada SPEC §5: assunto + corpo neutro (notify) + frase do e-mail. */
export function retentionText(
	kind: "trial" | "inactive" | "churn",
	step: number,
) {
	if (kind === "trial") {
		if (step === 3)
			return {
				subject: "sua degustação acaba em 3 dias",
				body: "Seu período de teste termina em 3 dias.",
				email: "Seu período de teste (degustação) do AGENVA termina em 3 dias.",
			};
		if (step === 1)
			return {
				subject: "sua degustação acaba amanhã",
				body: "Seu período de teste termina amanhã.",
				email: "Seu período de teste (degustação) do AGENVA termina amanhã.",
			};
		return {
			subject: "sua degustação acabou",
			body: "Seu período de teste terminou. A agenda fica somente leitura.",
			email:
				"Sua degustação do AGENVA acabou — a agenda fica somente leitura. Assine para continuar usando.",
		};
	}
	if (kind === "inactive") {
		if (step === 7)
			return {
				subject: "sua agenda está vazia há 7 dias",
				body: "Faz 7 dias que você não registra atendimentos.",
				email:
					"Faz 7 dias que sua agenda não registra um atendimento. Seu histórico e seus clientes continuam guardados.",
			};
		if (step === 14)
			return {
				subject: "ainda quer usar sua agenda?",
				body: "Faz 14 dias sem atendimentos registrados.",
				email:
					"Faz 14 dias que sua agenda não registra um atendimento. Se precisar de ajuda para retomar, é só chamar.",
			};
		return {
			subject: "sua agenda continua guardada",
			body: "Faz 30 dias sem atendimentos; seus dados estão intactos.",
			email:
				"Sua agenda continua guardada: clientes, histórico e horários estão intactos. Quando quiser voltar, está tudo pronto.",
		};
	}
	return {
		subject: "tudo certo por aí?",
		body: "Notamos menos agendamentos que o usual. Precisa de ajuda?",
		email:
			"Notamos menos agendamentos que o usual nas últimas semanas. Se algo travou ou precisar de ajuda, é só chamar o suporte.",
	};
}

type Target = {
	businessId: string;
	ownerId: string;
	ownerName: string;
	ownerEmail: string;
	ref: string;
	step: number;
};

/** Marca ANTES de enviar (idempotente); false = já saiu. */
async function markFresh(
	databaseUrl: string,
	t: {
		businessId: string;
		kind: "trial" | "inactive" | "churn";
		ref: string;
		step: number;
	},
): Promise<boolean> {
	const db = getDb(databaseUrl);
	const fresh = await db
		.insert(retentionNotices)
		.values(t)
		.onConflictDoNothing()
		.returning({ step: retentionNotices.step });
	return fresh.length > 0;
}

/** notify (central in-app) + e-mail (com URL; rodapé unsubscribe quando pedido). */
async function deliver(
	databaseUrl: string,
	t: Target,
	kind: "trial" | "inactive" | "churn",
	unsubscribe: boolean,
): Promise<void> {
	const text = retentionText(kind, t.step);
	await notify(databaseUrl, {
		userId: t.ownerId,
		type: "retention",
		title: text.subject,
		body: text.body,
	});
	// Fail-close RF-R6/AC6 (LGPD): e-mail de reengajamento com unsubscribe
	// 1-click só sai com INTERNAL_KEY — sem pepper o token seria inutilizável
	// (endpoint 503) e o titular não conseguiria cancelar. notify in-app
	// continua best-effort (já gravado acima).
	const pepper = process.env.INTERNAL_KEY ?? "";
	if (unsubscribe && !pepper) return;
	const token = emailPrefToken(t.ownerId);
	const footer = unsubscribe
		? `<hr><p style="font-size:12px;color:#666">Não quer mais receber e-mails de novidades? <a href="${API_ORIGIN}/v1/p/email-pref/${t.ownerId}?token=${token}">Cancelar e-mails</a>.</p>`
		: "";
	const support =
		kind === "inactive" || kind === "churn"
			? `<p>Precisa de ajuda? <a href="${WHATSAPP}">Fale com o suporte</a>.</p>`
			: "";
	await sendEmail({
		to: t.ownerEmail,
		subject: `AGENVA: ${text.subject}`,
		html: `<h2>Olá, ${escapeHtml(t.ownerName)}</h2><p>${escapeHtml(text.email)}</p>${support}<p><a href="${SUBSCRIPTION_URL}">Minha assinatura</a></p>${footer}`,
	});
}

/** 1º users do business por created_at (mesma regra do billing-notices). */
async function ownerOf(databaseUrl: string, businessId: string) {
	const db = getDb(databaseUrl);
	const rows = await db
		.select()
		.from(users)
		.where(eq(users.businessId, businessId))
		.orderBy(users.createdAt)
		.limit(1);
	return rows[0];
}

/** Trial D-3/D-1/D+1: transacional, sem opt-in. */
async function trialNotices(databaseUrl: string): Promise<number> {
	const db = getDb(databaseUrl);
	const rows = await db
		.select({
			id: businesses.id,
			trialEndsAt: businesses.trialEndsAt,
		})
		.from(businesses)
		.where(
			and(
				eq(businesses.subscriptionStatus, "pilot"),
				isNotNull(businesses.trialEndsAt),
			),
		);
	let sent = 0;
	for (const biz of rows) {
		const left = daysLeft(biz.trialEndsAt as Date);
		// o aviso mais avançado que já deveria ter saído (como dueStep)
		const reached = TRIAL_STEPS.filter((s) => left <= s);
		if (reached.length === 0) continue;
		const step = Math.min(...reached);
		const ref = brDate(biz.trialEndsAt as Date);
		const owner = await ownerOf(databaseUrl, biz.id);
		if (!owner) continue;
		const fresh = await markFresh(databaseUrl, {
			businessId: biz.id,
			kind: "trial",
			ref,
			step,
		});
		if (!fresh) continue;
		await deliver(
			databaseUrl,
			{
				businessId: biz.id,
				ownerId: owner.id,
				ownerName: owner.name,
				ownerEmail: owner.email,
				ref,
				step,
			},
			"trial",
			false,
		);
		sent++;
	}
	return sent;
}

/** Inatividade 7/14/30d: exige retention_opt_in (LGPD). */
async function inactiveNotices(databaseUrl: string): Promise<number> {
	const db = getDb(databaseUrl);
	const rows = await db.execute<{
		business_id: string;
		days: number;
		ref: string;
		owner_id: string;
		owner_name: string;
		owner_email: string;
	}>(sql`
			SELECT b.id AS business_id,
				(now()::date - COALESCE(
					(SELECT MAX(a.created_at) FROM appointments a
						WHERE a.business_id = b.id AND a.source <> 'block'),
					b.created_at)::date) AS days,
				COALESCE(
					(SELECT MAX(a.created_at) FROM appointments a
						WHERE a.business_id = b.id AND a.source <> 'block'),
					b.created_at)::date::text AS ref,
				u.id AS owner_id, u.name AS owner_name, u.email AS owner_email
			FROM businesses b
			JOIN LATERAL (
				SELECT * FROM users WHERE business_id = b.id ORDER BY created_at LIMIT 1
			) u ON true
			WHERE u.retention_opt_in = true
				AND (
					b.subscription_status = 'active'
					OR (b.subscription_status = 'pilot'
						AND (b.trial_ends_at IS NULL OR b.trial_ends_at > now()))
				)
		`);
	let sent = 0;
	for (const r of rows) {
		for (const step of INACTIVE_STEPS) {
			if (r.days < step) continue;
			const fresh = await markFresh(databaseUrl, {
				businessId: r.business_id,
				kind: "inactive",
				ref: r.ref,
				step,
			});
			if (!fresh) continue;
			await deliver(
				databaseUrl,
				{
					businessId: r.business_id,
					ownerId: r.owner_id,
					ownerName: r.owner_name,
					ownerEmail: r.owner_email,
					ref: r.ref,
					step,
				},
				"inactive",
				true,
			);
			sent++;
		}
	}
	return sent;
}

/** Churn 1×/mês: pagante active com uso em queda (ADR-R7). */
async function churnNotices(databaseUrl: string): Promise<number> {
	const db = getDb(databaseUrl);
	const month = brDate(new Date()).slice(0, 7);
	const rows = await db.execute<{
		business_id: string;
		owner_id: string;
		owner_name: string;
		owner_email: string;
	}>(sql`
			SELECT b.id AS business_id,
				u.id AS owner_id, u.name AS owner_name, u.email AS owner_email
			FROM businesses b
			JOIN LATERAL (
				SELECT * FROM users WHERE business_id = b.id ORDER BY created_at LIMIT 1
			) u ON true
			WHERE b.subscription_status = 'active'
				AND (
					SELECT count(*) FROM appointments a
					WHERE a.business_id = b.id AND a.source <> 'block'
						AND a.created_at >= now() - interval '28 days'
						AND a.created_at < now() - interval '14 days'
				) >= 2
				AND (
					SELECT count(*) FROM appointments a
					WHERE a.business_id = b.id AND a.source <> 'block'
						AND a.created_at >= now() - interval '14 days'
				) * 2 <= (
					SELECT count(*) FROM appointments a
					WHERE a.business_id = b.id AND a.source <> 'block'
						AND a.created_at >= now() - interval '28 days'
						AND a.created_at < now() - interval '14 days'
				)
		`);
	let sent = 0;
	for (const r of rows) {
		const fresh = await markFresh(databaseUrl, {
			businessId: r.business_id,
			kind: "churn",
			ref: month,
			step: 0,
		});
		if (!fresh) continue;
		await deliver(
			databaseUrl,
			{
				businessId: r.business_id,
				ownerId: r.owner_id,
				ownerName: r.owner_name,
				ownerEmail: r.owner_email,
				ref: month,
				step: 0,
			},
			"churn",
			true,
		);
		sent++;
	}
	return sent;
}

/** Roda os 3 triggers; nunca lança para o chamador (billing-daily segue). */
export async function sendRetentionNotices(
	databaseUrl: string,
): Promise<RetentionCount> {
	const trial = await trialNotices(databaseUrl);
	const inactive = await inactiveNotices(databaseUrl);
	const churn = await churnNotices(databaseUrl);
	return { trial, inactive, churn };
}
