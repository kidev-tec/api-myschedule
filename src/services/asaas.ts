/**
 * Service Asaas (billing, RF-14 — SPEC .planning/billing-asaas/SPEC.md).
 *
 * O app NUNCA fala com o Asaas direto: a chave fica no .env do servidor.
 * Sandbox em desenvolvimento (ASAAS_BASE_URL), produção troca só env.
 * Sem ASAAS_API_KEY no ambiente → configured=false → rota de checkout
 * responde 503 fail-closed (mesma filosofia das rotas internas).
 *
 * Testes SEMPRE mockam o fetch — nunca chamam o sandbox real.
 */

const ASASA_DEFAULT_BASE_URL = "https://api-sandbox.asaas.com";

export type AsaasConfig = {
	apiKey: string;
	baseUrl: string;
};

export type AsaasCustomer = { id: string };
export type AsaasSubscription = { id: string; invoiceUrl?: string };

/** Lê a config do ambiente; null quando não há chave (fail-closed na rota). */
export function loadAsaasConfig(
	env: Record<string, string | undefined>,
): AsaasConfig | null {
	const apiKey = env.ASAAS_API_KEY;
	if (!apiKey || apiKey.trim() === "") return null;
	return {
		apiKey,
		baseUrl: (env.ASAAS_BASE_URL ?? ASASA_DEFAULT_BASE_URL)
			.replace(/\/$/, "")
			.replace(/\/v3$/, ""),
	};
}

async function asaasFetch<T>(
	config: AsaasConfig,
	path: string,
	body?: unknown,
	method: "POST" | "GET" | "DELETE" | "PUT" = "POST",
): Promise<T> {
	const resp = await fetch(`${config.baseUrl}${path}`, {
		method,
		headers: {
			"Content-Type": "application/json",
			access_token: config.apiKey,
		},
		...(method === "POST" || method === "PUT"
			? { body: JSON.stringify(body) }
			: {}),
	});
	if (!resp.ok) {
		const detail = await resp.text().catch(() => "");
		throw new Error(`Asaas ${resp.status}: ${detail.slice(0, 200)}`);
	}
	return (await resp.json()) as T;
}

/** Cria (ou recupera por cpfCnpj/externalReference) o customer no Asaas. */
export function createCustomer(
	config: AsaasConfig,
	input: {
		name: string;
		email: string;
		externalReference: string;
		cpfCnpj: string;
	},
): Promise<AsaasCustomer> {
	return asaasFetch<AsaasCustomer>(config, "/v3/customers", {
		name: input.name,
		email: input.email,
		externalReference: input.externalReference,
		cpfCnpj: input.cpfCnpj,
	});
}

/** Atualiza o CPF/CNPJ de um customer existente. */
export function updateCustomerCpf(
	config: AsaasConfig,
	customerId: string,
	cpfCnpj: string,
): Promise<AsaasCustomer> {
	return asaasFetch<AsaasCustomer>(
		config,
		`/v3/customers/${customerId}`,
		{ cpfCnpj },
		"POST",
	);
}

/** Assinatura mensal; o Asaas gera a primeira cobrança e a invoiceUrl. */
export function createSubscription(
	config: AsaasConfig,
	input: { customerId: string; nextDueDate: string; valueCents: number },
): Promise<AsaasSubscription> {
	return asaasFetch<AsaasSubscription>(config, "/v3/subscriptions", {
		customer: input.customerId,
		billingType: "UNDEFINED", // cliente escolhe pix/boleto/cartão na página
		value: input.valueCents / 100,
		nextDueDate: input.nextDueDate,
		cycle: "MONTHLY",
		description: "AGENVA — plano mensal",
	});
}

/** Muda o valor das próximas cobranças (fim do preço promocional). */
export async function updateSubscriptionValue(
	config: AsaasConfig,
	subscriptionId: string,
	valueCents: number,
): Promise<void> {
	await asaasFetch(
		config,
		`/v3/subscriptions/${subscriptionId}`,
		{ value: valueCents / 100, updatePendingPayments: true },
		"PUT",
	);
}

/** Marca as cobranças do plano anual (o aviso do Asaas devolve o texto). */
export const ANNUAL_REFERENCE = "agenva-annual";

export type AsaasPayment = {
	id: string;
	customer?: string;
	subscription?: string | null;
	installment?: string | null;
	externalReference?: string | null;
	status: string;
	dueDate?: string;
	value?: number;
	invoiceUrl?: string;
};

/**
 * Plano anual: cobrança única. À vista, a pessoa escolhe Pix, boleto ou
 * cartão; parcelado é só no cartão, com o total já calculado com juros.
 */
export function createAnnualPayment(
	config: AsaasConfig,
	input: {
		customerId: string;
		dueDate: string;
		totalCents: number;
		installments: number;
	},
): Promise<AsaasPayment> {
	const total = input.totalCents / 100;
	return asaasFetch<AsaasPayment>(config, "/v3/payments", {
		customer: input.customerId,
		dueDate: input.dueDate,
		description: "AGENVA — plano anual",
		externalReference: ANNUAL_REFERENCE,
		...(input.installments > 1
			? {
					billingType: "CREDIT_CARD",
					installmentCount: input.installments,
					totalValue: total,
				}
			: { billingType: "UNDEFINED", value: total }),
	});
}

async function listPayments(
	config: AsaasConfig,
	query: string,
): Promise<AsaasPayment[]> {
	const page = await asaasFetch<{ data: AsaasPayment[] }>(
		config,
		`/v3/payments?${query}&limit=20`,
		undefined,
		"GET",
	);
	return page.data;
}

export function listSubscriptionPayments(
	config: AsaasConfig,
	subscriptionId: string,
) {
	return listPayments(config, `subscription=${subscriptionId}`);
}

/** `ref` é o parcelamento ou, à vista, a própria cobrança. */
export function isInstallmentRef(installments: number | null): boolean {
	return Number(installments) > 1;
}

export async function listAnnualPayments(
	config: AsaasConfig,
	ref: string,
	installments: number | null,
): Promise<AsaasPayment[]> {
	if (isInstallmentRef(installments)) {
		return listPayments(config, `installment=${ref}`);
	}
	return [
		await asaasFetch<AsaasPayment>(
			config,
			`/v3/payments/${ref}`,
			undefined,
			"GET",
		),
	];
}

/** Apaga a cobrança anual que não foi paga. 404 = já não existe. */
export async function deleteAnnualPayment(
	config: AsaasConfig,
	ref: string,
	installments: number | null,
): Promise<void> {
	const kind = isInstallmentRef(installments) ? "installments" : "payments";
	try {
		await asaasFetch(config, `/v3/${kind}/${ref}`, undefined, "DELETE");
	} catch (e) {
		if (!String(e).includes("Asaas 404")) throw e;
	}
}

export type SubscriptionState =
	| { kind: "payable"; invoiceUrl: string; valueCents?: number } // cobrança em aberto
	| { kind: "processing" } // sem cobrança em aberto (pagamento em análise)
	| { kind: "gone" }; // não existe mais no Asaas: pode criar outra

/** Situação de uma assinatura já criada (cliente voltou sem ter pago). */
export async function getSubscriptionState(
	config: AsaasConfig,
	subscriptionId: string,
): Promise<SubscriptionState> {
	let sub: { status?: string; deleted?: boolean };
	try {
		sub = await asaasFetch(
			config,
			`/v3/subscriptions/${subscriptionId}`,
			undefined,
			"GET",
		);
	} catch (e) {
		if (String(e).includes("Asaas 404")) return { kind: "gone" };
		throw e;
	}
	if (sub.deleted || sub.status !== "ACTIVE") return { kind: "gone" };

	return openCharge(await listSubscriptionPayments(config, subscriptionId));
}

/** Da mais antiga para a mais nova. */
export function byDueDate(a: AsaasPayment, b: AsaasPayment): number {
	return String(a.dueDate).localeCompare(String(b.dueDate));
}

/** Cobrança em aberto mais antiga: é a que regulariza a conta. */
function openCharge(payments: AsaasPayment[]): SubscriptionState {
	const open = payments
		.filter((p) => p.invoiceUrl && OPEN.includes(p.status))
		.sort(byDueDate)[0];
	return open
		? {
				kind: "payable",
				invoiceUrl: open.invoiceUrl as string,
				...(open.value === undefined
					? {}
					: { valueCents: Math.round(open.value * 100) }),
			}
		: { kind: "processing" };
}

const OPEN = ["PENDING", "OVERDUE"];
/** Situações em que o dinheiro não volta a ser cobrado nessa cobrança. */
const CLOSED = ["REFUNDED", "CHARGEBACK_REQUESTED", "DELETED"];

/** Situação da cobrança anual já criada. */
export async function getAnnualState(
	config: AsaasConfig,
	ref: string,
	installments: number | null,
): Promise<SubscriptionState> {
	let payments: (AsaasPayment & { deleted?: boolean })[];
	try {
		payments = await listAnnualPayments(config, ref, installments);
	} catch (e) {
		if (String(e).includes("Asaas 404")) return { kind: "gone" };
		throw e;
	}
	const alive = payments.filter(
		(p) => !p.deleted && !CLOSED.includes(p.status),
	);
	if (alive.length === 0) return { kind: "gone" };
	// parcelamento pago deixa parcelas confirmadas: não há mais o que cobrar
	if (alive.some((p) => !OPEN.includes(p.status))) {
		return { kind: "processing" };
	}
	return openCharge(alive);
}

/**
 * Cancela a assinatura. O Asaas também apaga as cobranças pendentes/vencidas
 * dela. Já não existir lá (404) conta como cancelada.
 */
export async function cancelSubscription(
	config: AsaasConfig,
	subscriptionId: string,
): Promise<void> {
	try {
		await asaasFetch(
			config,
			`/v3/subscriptions/${subscriptionId}`,
			undefined,
			"DELETE",
		);
	} catch (e) {
		if (!String(e).includes("Asaas 404")) throw e;
	}
}
