/**
 * RF-S3 (SPEC-seguranca-lgpd v1.0.0, ADR-5) — exportação de dados do
 * titular (art.18 II). Espelho EXATO das tabelas apagadas pelo cascade do
 * DELETE /v1/auth/account (ordem FK lá; aqui só SELECT por business/user).
 *
 * GET (leitura) — isento do paywall (app.ts readOnlyPaths: GET passa).
 * Consumidores: GET /v1/me/export (titular) e
 * GET /v1/admin/tenants/:id/export (platform_admin, painel).
 */

import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/connection.js";
import {
	appointments,
	billingNotices,
	billingPayments,
	businesses,
	cashSessions,
	charges,
	clients,
	deviceTokens,
	financialGoals,
	loyaltyCards,
	loyaltyPrograms,
	messageTemplates,
	notifications,
	professionalLinks,
	promoLinkUses,
	serviceKitItems,
	services,
	subscriptions,
	supportTicketMessages,
	supportTickets,
	timeOffs,
	transactions,
	users,
	waitlist,
	workingHours,
} from "../db/schema.js";

export async function exportBusinessData(
	db: Db,
	businessId: string,
): Promise<Record<string, unknown[]>> {
	const bizRows = await db
		.select()
		.from(businesses)
		.where(eq(businesses.id, businessId));
	const biz = bizRows[0];
	if (!biz) return {};

	const userRows = await db
		.select()
		.from(users)
		.where(eq(users.businessId, businessId));
	const userIds = userRows.map((u) => u.id);

	const clientRows = await db
		.select()
		.from(clients)
		.where(eq(clients.businessId, businessId));
	const clientIds = clientRows.map((c) => c.id);

	const serviceRows = await db
		.select()
		.from(services)
		.where(eq(services.businessId, businessId));
	const serviceIds = serviceRows.map((s) => s.id);

	const ticketRows = await db
		.select()
		.from(supportTickets)
		.where(eq(supportTickets.businessId, businessId));
	const ticketIds = ticketRows.map((t) => t.id);

	const byBusiness = {
		clients: clientRows,
		appointments: await db
			.select()
			.from(appointments)
			.where(eq(appointments.businessId, businessId)),
		services: serviceRows,
		transactions: await db
			.select()
			.from(transactions)
			.where(eq(transactions.businessId, businessId)),
		charges: await db
			.select()
			.from(charges)
			.where(eq(charges.businessId, businessId)),
		financial_goals: await db
			.select()
			.from(financialGoals)
			.where(eq(financialGoals.businessId, businessId)),
		cash_sessions: await db
			.select()
			.from(cashSessions)
			.where(eq(cashSessions.businessId, businessId)),
		loyalty_programs: await db
			.select()
			.from(loyaltyPrograms)
			.where(eq(loyaltyPrograms.businessId, businessId)),
		message_templates: await db
			.select()
			.from(messageTemplates)
			.where(eq(messageTemplates.businessId, businessId)),
		subscriptions: await db
			.select()
			.from(subscriptions)
			.where(eq(subscriptions.businessId, businessId)),
		waitlist: await db
			.select()
			.from(waitlist)
			.where(eq(waitlist.businessId, businessId)),
		time_offs: await db
			.select()
			.from(timeOffs)
			.where(eq(timeOffs.businessId, businessId)),
		notifications: await db
			.select()
			.from(notifications)
			.where(eq(notifications.businessId, businessId)),
		professional_links: await db
			.select()
			.from(professionalLinks)
			.where(
				sql`${professionalLinks.aggregatorBusinessId} = ${businessId} OR ${professionalLinks.professionalUserId} IN (SELECT id FROM ${users} WHERE ${users.businessId} = ${businessId})`,
			),
		support_tickets: ticketRows,
		billing_payments: await db
			.select()
			.from(billingPayments)
			.where(eq(billingPayments.businessId, businessId)),
		billing_notices: await db
			.select()
			.from(billingNotices)
			.where(eq(billingNotices.businessId, businessId)),
	};

	const child = {
		users: userRows,
		// netos por FK (mesma árvore do DELETE)
		service_kit_items:
			serviceIds.length > 0
				? await db
						.select()
						.from(serviceKitItems)
						.where(inArray(serviceKitItems.kitId, serviceIds))
				: [],
		loyalty_cards:
			clientIds.length > 0
				? await db
						.select()
						.from(loyaltyCards)
						.where(inArray(loyaltyCards.clientId, clientIds))
				: [],
		support_ticket_messages:
			ticketIds.length > 0
				? await db
						.select()
						.from(supportTicketMessages)
						.where(inArray(supportTicketMessages.ticketId, ticketIds))
				: [],
		// 0041: promo_links são globais (plataforma); do titular ficam só os usos
		promo_link_uses: await db
			.select()
			.from(promoLinkUses)
			.where(eq(promoLinkUses.businessId, businessId)),
		working_hours:
			userIds.length > 0
				? await db
						.select()
						.from(workingHours)
						.where(inArray(workingHours.userId, userIds))
				: [],
		devices:
			userIds.length > 0
				? await db
						.select()
						.from(deviceTokens)
						.where(inArray(deviceTokens.userId, userIds))
				: [],
	};

	return { business: [biz], ...child, ...byBusiness };
}
