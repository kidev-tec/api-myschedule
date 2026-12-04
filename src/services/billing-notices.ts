/** Avisos da assinatura: vencimento (app + e-mail) e contestação (painel). */

import { asc, eq, sql } from "drizzle-orm";
import { getDb } from "../db/connection.js";
import { billingNotices, businesses, users } from "../db/schema.js";
import { brDate, type Plan } from "../domain/pricing.js";
import { sendEmail } from "./email.js";
import { notify } from "./notify.js";

/** Dias até o vencimento em que se avisa (negativo = depois). */
const STEPS: Record<Plan, number[]> = {
	monthly: [3, 0, -2],
	annual: [30, 15, 7, 1],
};
/** Aviso velho não serve mais (ex.: a tarefa ficou dias parada). */
const LATE_LIMIT = -7;

/** Dia do calendário no Brasil: faltam quantos dias? */
export function daysLeft(paidUntil: Date, now = new Date()): number {
	return Math.round(
		(Date.parse(brDate(paidUntil)) - Date.parse(brDate(now))) / 86_400_000,
	);
}

/** O aviso mais recente que já deveria ter saído; null = nenhum ainda. */
export function dueStep(plan: Plan, left: number): number | null {
	if (left < LATE_LIMIT || (plan === "annual" && left < 0)) return null;
	const reached = STEPS[plan].filter((s) => left <= s);
	return reached.length > 0 ? Math.min(...reached) : null;
}

/** Onde a assinatura é gerenciada (o app das lojas não vende nem leva para lá). */
export const SUBSCRIPTION_URL = "https://agenva.app.br/assinatura";

/**
 * Texto do aviso. `body` vai no push e no app: neutro, sem pedir para pagar
 * nem citar outro lugar (regras da Apple e do Google). `email` pode levar
 * ao site.
 */
export function noticeText(plan: Plan, left: number, paidUntil: Date) {
	const [y, m, d] = brDate(paidUntil).split("-");
	const when = `${d}/${m}/${y}`;
	const name = plan === "annual" ? "Seu plano anual" : "Sua assinatura";
	const title =
		left < 0
			? "Assinatura vencida"
			: left === 0
				? `${name} vence hoje`
				: left === 1
					? `${name} vence amanhã`
					: `${name} vence em ${left} dias`;
	const body =
		plan === "annual"
			? `Vence em ${when} e não renova sozinho.`
			: left < 0
				? `Venceu em ${when}. Até o pagamento, a agenda fica só para consulta. Se já pagou, aguarde a confirmação.`
				: `Vence em ${when}. Se você paga com cartão, a cobrança é automática.`;
	const email =
		plan === "monthly" && left >= 0
			? `${body} Pix e boleto: pague pelo link enviado pelo Asaas ou em ${SUBSCRIPTION_URL}.`
			: `${body} Para renovar, acesse ${SUBSCRIPTION_URL}.`;
	return { title, body, email };
}

function escapeHtml(text: string) {
	return text.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Manda os avisos do dia. Cada aviso sai uma vez por vencimento. */
export async function sendBillingNotices(databaseUrl: string): Promise<number> {
	const db = getDb(databaseUrl);
	const rows = await db
		.select()
		.from(businesses)
		.where(
			sql`${businesses.paidUntil} IS NOT NULL AND ${businesses.plan} IS NOT NULL
				AND ${businesses.subscriptionStatus} IN ('active', 'past_due')
				AND ${businesses.suspendedAt} IS NULL
				AND ${businesses.paidUntil} BETWEEN now() - interval '9 days' AND now() + interval '31 days'`,
		);
	let sent = 0;
	for (const biz of rows) {
		const plan = biz.plan as Plan;
		const paidUntil = biz.paidUntil as Date;
		const left = daysLeft(paidUntil);
		const step = dueStep(plan, left);
		if (step === null) continue;
		// marca antes de enviar: duas execuções juntas não mandam em dobro
		const fresh = await db
			.insert(billingNotices)
			.values({ businessId: biz.id, paidUntil, step })
			.onConflictDoNothing()
			.returning({ step: billingNotices.step });
		if (fresh.length === 0) continue;
		const owner = (
			await db
				.select()
				.from(users)
				.where(eq(users.businessId, biz.id))
				.orderBy(asc(users.createdAt))
				.limit(1)
		)[0];
		if (!owner) continue;
		const { title, body, email } = noticeText(plan, left, paidUntil);
		await notify(databaseUrl, {
			userId: owner.id,
			type: "billing",
			title,
			body,
		});
		await sendEmail({
			to: owner.email,
			subject: `AGENVA: ${title}`,
			html: `<h2>${escapeHtml(title)}</h2><p>Olá, ${escapeHtml(owner.name)}.</p><p>${escapeHtml(email)}</p><p><a href="${SUBSCRIPTION_URL}">Minha assinatura</a></p>`,
		});
		sent++;
	}
	return sent;
}

/** Contestação no cartão: avisa quem cuida do painel. */
export async function alertAdmins(databaseUrl: string, businessId: string) {
	const db = getDb(databaseUrl);
	const [biz] = await db
		.select({ name: businesses.name })
		.from(businesses)
		.where(eq(businesses.id, businessId));
	const admins = await db
		.select()
		.from(users)
		.where(eq(users.role, "platform_admin"));
	const name = (biz as { name: string }).name;
	for (const admin of admins) {
		const title = "Pagamento contestado";
		const body = `${name} contestou um pagamento no cartão. Veja a cobrança no Asaas.`;
		await notify(databaseUrl, {
			userId: admin.id,
			type: "billing",
			title,
			body,
		});
		await sendEmail({
			to: admin.email,
			subject: `AGENVA: ${title}`,
			html: `<p>${escapeHtml(body)}</p>`,
		});
	}
}
