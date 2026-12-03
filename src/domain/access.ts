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

/**
 * Status que vale AGORA. Degustação vencida = 'incomplete' (precisa assinar);
 * apps antigos já mandam 'incomplete' para a tela de assinatura.
 */
export function effectiveStatus(
	status: string | null,
	trialEndsAt: Date | null,
	now = new Date(),
): string {
	if (status === "pilot" && trialEndsAt !== null && trialEndsAt <= now) {
		return "incomplete";
	}
	return status ?? "incomplete";
}

/** Fail-closed: só 'active' e 'pilot' dentro do prazo. */
export function hasAccess(status: string | null, trialEndsAt: Date | null) {
	const current = effectiveStatus(status, trialEndsAt);
	return current === "active" || current === "pilot";
}
