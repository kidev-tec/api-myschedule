/**
 * POST /v1/auth/sync — espelha o usuário do Firebase no Postgres.
 *
 * Chamado pelo app no 1º login (e a cada login para refresh do perfil).
 * Fluxo: middleware já validou o ID token → aqui fazemos upsert por
 * firebase_uid. Se o usuário é novo, cria também o business com
 * 7 dias de degustação (domain/access.ts)
 * — o MVP trata 1 profissional = 1 business (multi-profissional no mesmo
 * business entra em F2 via convite).
 *
 * Idempotente: chamar 2x não duplica nada.
 */

import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { getDb } from "../db/connection.js";
import {
	appointments,
	businesses,
	cashSessions,
	charges,
	clients,
	deviceTokens,
	financialGoals,
	loyaltyCards,
	loyaltyPrograms,
	messageTemplates,
	serviceKitItems,
	services,
	subscriptions,
	supportTickets,
	transactions,
	users,
	workingHours,
} from "../db/schema.js";
import { exportBusinessData } from "../domain/data-export.js";
import { clientIp } from "../middleware/admin-guard.js";
import {
	cancelSubscription,
	deleteAnnualPayment,
	getAnnualState,
	loadAsaasConfig,
} from "../services/asaas.js";
import { provisionUser } from "../services/provision-user.js";
import type { AppEnv } from "../types.js";
import { rateLimited } from "./public-booking.js";

export { slugify } from "../services/provision-user.js";

export function authSyncRoutes(databaseUrl: string) {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.post("/auth/sync", async (c) => {
		// C19: 30 req/min/IP no 1º ponto do handler — o token já foi validado
		// pelo middleware (barato); o caro é o upsert + provision. Limite
		// antes de tocar o banco. 429 com Retry-After.
		const ip = clientIp(c as never);
		if (
			process.env.NODE_ENV !== "test" &&
			rateLimited(`authsync:${ip}`, 30, 60_000)
		) {
			return c.json({ error: "muitas tentativas, aguarde um minuto" }, 429, {
				"Retry-After": "60",
			});
		}
		const authUser = c.get("authUser");
		const body = await c.req
			.json()
			.catch(() => ({}) as Record<string, unknown>);
		const name =
			(typeof body.name === "string" && body.name.trim()) ||
			authUser.name ||
			undefined;
		// Segmento pode vir no 1º sync (onboarding passo 0). Se veio e é
		// válido, define o business já na criação (default segue 'beauty').
		const SYNC_SEGMENTS = [
			"beauty",
			"barber",
			"dental",
			"medical",
			"auto_detailing",
			"pet_grooming",
			"veterinary",
			"mechanic",
			"other",
		] as const;
		const syncSegment =
			typeof body.business_type === "string" &&
			(SYNC_SEGMENTS as readonly string[]).includes(body.business_type)
				? body.business_type
				: undefined;

		// 1) usuário já existe? (upsert por firebase_uid)
		const existing = await db
			.select()
			.from(users)
			.where(eq(users.firebaseUid, authUser.uid))
			.limit(1);

		const user = existing.at(0);
		if (user) {
			// atualiza nome/email se mudaram no Firebase; token sem nome (logo
			// após o cadastro) não pode apagar o nome que já está salvo
			const fresh = {
				name: name ?? user.name,
				email: authUser.email ?? user.email,
			};
			await db.update(users).set(fresh).where(eq(users.id, user.id));
			const biz = await db
				.select()
				.from(businesses)
				.where(eq(businesses.id, user.businessId))
				.limit(1);
			return c.json({
				user: { ...user, ...fresh },
				business: biz[0] ?? null,
			});
		}

		// 2) novo usuário → cria business + user em transação
		const created = await provisionUser(db, authUser, {
			name,
			segment: syncSegment,
		});

		return c.json(created, 201);
	});

	/**
	 * GET /v1/me/export — exportação dos dados do titular (LGPD art. 18, II).
	 *
	 * Espelho exato das tabelas que o DELETE /auth/account apaga (cascade
	 * FK). GET = leitura → isento do paywall. Rate limit 1/h por business
	 * (dump full é pesado; art.18 não exige mais que 1 formato JSON).
	 */
	routes.get("/me/export", async (c) => {
		const authUser = c.get("authUser");
		const me = (
			await db
				.select({ id: users.id, businessId: users.businessId })
				.from(users)
				.where(eq(users.firebaseUid, authUser.uid))
				.limit(1)
		)[0];
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);
		if (rateLimited(`export:${me.businessId}`, 1, 3_600_000)) {
			return c.json(
				{
					error:
						"Exportação disponível 1 vez por hora. Tente novamente mais tarde.",
				},
				429,
			);
		}
		const data = await exportBusinessData(db, me.businessId);
		return c.json({
			exported_at: new Date().toISOString(),
			...data,
		});
	});

	/**
	 * DELETE /v1/auth/account — exclusão da conta (LGPD art. 18, VI).
	 *
	 * Apaga TODOS os dados do usuário e do business em cascata (ordem FK),
	 * dentro de uma transação. O registro no Firebase Auth é removido depois
	 * (best-effort: se falhar, o Postgres já está limpo e o login seguinte
	 * recria um user órfão novo via sync — nunca trava a exclusão).
	 *
	 * Antes de tudo cancela a assinatura no Asaas: sem a conta, a pessoa não
	 * teria como parar a cobrança. Se o cancelamento falhar, nada é apagado.
	 *
	 * App chama com confirmação dupla (digitar EXCLUIR) — ver settings_page.
	 */
	routes.delete("/auth/account", async (c) => {
		const authUser = c.get("authUser");
		const me = (
			await db
				.select()
				.from(users)
				.where(eq(users.firebaseUid, authUser.uid))
				.limit(1)
		)[0];
		/* v8 ignore next -- atingível (teste 404 abaixo cobre), mas o v8 coverage
		   com pool: forks desloca coveredBy entre workers neste arquivo */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);

		const biz = (
			await db
				.select({
					subscriptionId: businesses.asaasSubscriptionId,
					annualRef: businesses.annualRef,
					installments: businesses.annualInstallments,
				})
				.from(businesses)
				.where(eq(businesses.id, me.businessId))
				.limit(1)
		)[0]!;
		if (biz.subscriptionId || biz.annualRef) {
			try {
				const config = loadAsaasConfig(process.env);
				if (!config) throw new Error("ASAAS_API_KEY ausente");
				if (biz.subscriptionId) {
					await cancelSubscription(config, biz.subscriptionId);
				}
				// anual ainda não pago: apaga a cobrança; o já pago fica
				if (biz.annualRef) {
					const state = await getAnnualState(
						config,
						biz.annualRef,
						biz.installments,
					);
					if (state.kind === "payable") {
						await deleteAnnualPayment(config, biz.annualRef, biz.installments);
					}
				}
			} catch (e) {
				console.error("[conta] falha ao cancelar a assinatura no Asaas:", e);
				return c.json(
					{
						error:
							"Não conseguimos cancelar sua assinatura agora, então sua conta não foi excluída. Tente de novo em alguns minutos.",
					},
					503,
				);
			}
		}

		await db.transaction(async (tx) => {
			// ordem FK: netos → filhos → business/user por último
			// 0031: cobranças (→ appointments/transactions) primeiro
			await tx.delete(charges).where(eq(charges.businessId, me.businessId));
			await tx
				.delete(appointments)
				.where(eq(appointments.businessId, me.businessId));
			await tx
				.delete(transactions)
				.where(eq(transactions.businessId, me.businessId));
			await tx
				.delete(financialGoals)
				.where(eq(financialGoals.businessId, me.businessId));
			// 0028: caixas (opened_by → users) antes do usuário
			await tx
				.delete(cashSessions)
				.where(eq(cashSessions.businessId, me.businessId));
			await tx
				.delete(loyaltyCards)
				.where(
					sql`${loyaltyCards.clientId} IN (SELECT id FROM clients WHERE business_id = ${me.businessId})`,
				);
			await tx
				.delete(loyaltyPrograms)
				.where(eq(loyaltyPrograms.businessId, me.businessId));
			await tx
				.delete(messageTemplates)
				.where(eq(messageTemplates.businessId, me.businessId));
			await tx
				.delete(subscriptions)
				.where(eq(subscriptions.businessId, me.businessId));
			await tx.delete(clients).where(eq(clients.businessId, me.businessId));
			// itens de kit (0021) apontam pra services sem cascade
			await tx
				.delete(serviceKitItems)
				.where(
					sql`${serviceKitItems.kitId} IN (SELECT id FROM services WHERE business_id = ${me.businessId})`,
				);
			await tx.delete(services).where(eq(services.businessId, me.businessId));
			await tx.delete(workingHours).where(eq(workingHours.userId, me.id));
			await tx.delete(deviceTokens).where(eq(deviceTokens.userId, me.id));
			// 0036: chamados (created_by → users); as mensagens caem em cascata
			await tx
				.delete(supportTickets)
				.where(eq(supportTickets.businessId, me.businessId));
			await tx.delete(users).where(eq(users.id, me.id));
			await tx.delete(businesses).where(eq(businesses.id, me.businessId));
		});

		// best-effort: apaga do Firebase Auth também (roda DEPOIS do commit)
		let firebaseDeleted = true;
		try {
			const { getAuth } = await import("firebase-admin/auth");
			await getAuth().deleteUser(authUser.uid);
		} catch {
			firebaseDeleted = false;
		}

		return c.json({ ok: true, firebaseDeleted });
	});

	return routes;
}
