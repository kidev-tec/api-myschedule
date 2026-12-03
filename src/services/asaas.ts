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
	planValueCents: number;
};

export type AsaasCustomer = { id: string };
export type AsaasSubscription = { id: string; invoiceUrl?: string };

/** Lê a config do ambiente; null quando não há chave (fail-closed na rota). */
export function loadAsaasConfig(
	env: Record<string, string | undefined>,
): AsaasConfig | null {
	const apiKey = env.ASAAS_API_KEY;
	if (!apiKey || apiKey.trim() === "") return null;
	const cents = Number(env.ASAAS_PLAN_VALUE ?? "");
	return {
		apiKey,
		baseUrl: (env.ASAAS_BASE_URL ?? ASASA_DEFAULT_BASE_URL)
			.replace(/\/$/, "")
			.replace(/\/v3$/, ""),
		planValueCents: Number.isInteger(cents) && cents > 0 ? cents : 0,
	};
}

async function asaasFetch<T>(
	config: AsaasConfig,
	path: string,
	body?: unknown,
	method: "POST" | "GET" | "DELETE" = "POST",
): Promise<T> {
	const resp = await fetch(`${config.baseUrl}${path}`, {
		method,
		headers: {
			"Content-Type": "application/json",
			access_token: config.apiKey,
		},
		...(method === "POST" ? { body: JSON.stringify(body) } : {}),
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
	input: { customerId: string; nextDueDate: string },
): Promise<AsaasSubscription> {
	return asaasFetch<AsaasSubscription>(config, "/v3/subscriptions", {
		customer: input.customerId,
		billingType: "UNDEFINED", // cliente escolhe pix/boleto/cartão na página
		value: config.planValueCents / 100,
		nextDueDate: input.nextDueDate,
		cycle: "MONTHLY",
	});
}

export type SubscriptionState =
	| { kind: "payable"; invoiceUrl: string } // cobrança em aberto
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

	const payments = await asaasFetch<{
		data: { status: string; invoiceUrl?: string }[];
	}>(
		config,
		`/v3/payments?subscription=${subscriptionId}&limit=20`,
		undefined,
		"GET",
	);
	const open = payments.data.find(
		(p) => p.invoiceUrl && ["PENDING", "OVERDUE"].includes(p.status),
	);
	return open?.invoiceUrl
		? { kind: "payable", invoiceUrl: open.invoiceUrl }
		: { kind: "processing" };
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
