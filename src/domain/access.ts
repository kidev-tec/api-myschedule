/**
 * Quem pode usar o AGENVA (paywall, /me e link público usam a mesma regra).
 *
 * 'pilot' = acesso liberado sem cobrança:
 * - com trial_ends_at → degustação/cortesia, vale até essa data;
 * - sem trial_ends_at → grupo piloto antigo, não vence.
 */

export const TRIAL_DAYS = 7;

/** Campos do business de uma conta nova: degustação de 7 dias. */
export function newAccountTrial(now = new Date()) {
	return {
		subscriptionStatus: "pilot",
		trialEndsAt: new Date(now.getTime() + TRIAL_DAYS * 86_400_000),
	};
}

/** Dias de uso normal depois do vencimento, antes de virar só leitura. */
export const GRACE_DAYS = 3;

export type AccessFields = {
	subscriptionStatus: string | null;
	trialEndsAt: Date | null;
	paidUntil?: Date | null;
};

/**
 * Status que vale AGORA.
 * - degustação vencida = 'incomplete' (precisa assinar); apps antigos já
 *   mandam 'incomplete' para a tela de assinatura;
 * - paga até X: usa até X + 3 dias, mesmo se o aviso do Asaas se perder;
 * - cancelada: usa até o fim do período já pago, sem dias extras.
 */
export function effectiveStatus(biz: AccessFields, now = new Date()): string {
	const { subscriptionStatus: status, trialEndsAt, paidUntil } = biz;
	if (status === "pilot" && trialEndsAt !== null && trialEndsAt <= now) {
		return "incomplete";
	}
	if (paidUntil && (status === "active" || status === "past_due")) {
		const limit = paidUntil.getTime() + GRACE_DAYS * 86_400_000;
		return now.getTime() < limit ? "active" : "past_due";
	}
	if (paidUntil && status === "canceled" && now < paidUntil) return "active";
	return status ?? "incomplete";
}

/** Fail-closed: só 'active' e 'pilot' dentro do prazo. */
export function hasAccess(biz: AccessFields) {
	const current = effectiveStatus(biz);
	return current === "active" || current === "pilot";
}
