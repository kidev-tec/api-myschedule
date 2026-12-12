/**
 * Schema Drizzle — AGENVA (api)
 *
 * Regras de integridade (ver ARCHITECTURE.md):
 * - Overlap de appointments impossível no banco: EXCLUDE USING gist em
 *   tstzrange + business_id (aplica overlaps() do domain/booking.ts no nível SQL)
 * - Money: inteiros em centavos. Nunca float.
 * - Datas: timestamptz. Fuso de negócio America/Sao_Paulo na renderização.
 * - Soft-delete em clients (deleted_at); purge real via endpoint LGPD.
 *
 * Auth (BD-01, 09/09): Firebase Authentication. users.guarda firebase_uid —
 * a API valida o ID token do Firebase e resolve o user por firebase_uid.
 */

import { sql } from "drizzle-orm";
import {
	boolean,
	customType,
	date,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	primaryKey,
	text,
	time,
	timestamp,
	uniqueIndex,
	uuid,
	varchar,
} from "drizzle-orm/pg-core";

export const userRoleEnum = pgEnum("user_role", [
	"owner",
	"pro",
	"reception",
	// Admin MVP (SPEC-admin): administrador da plataforma. Autorização
	// efetiva é somente role no banco — allowlist de email é UX do frontend.
	"platform_admin",
]);
export const appointmentStatusEnum = pgEnum("appointment_status", [
	"pending",
	"confirmed",
	"done",
	"canceled",
	"noshow",
]);
export const appointmentSourceEnum = pgEnum("appointment_source", [
	"app",
	"public_link",
	// RF-A: bloqueio de horário do prestador (compromisso externo).
	// Ocupa slot como qualquer agendamento ativo; cancelar libera.
	"block",
]);
export const transactionTypeEnum = pgEnum("transaction_type", [
	"income",
	"expense",
]);
export const messageTemplateKindEnum = pgEnum("message_template_kind", [
	"reminder",
	"confirm",
	"birthday",
	"custom",
]);

export const waitlistStatusEnum = pgEnum("waitlist_status", [
	"waiting",
	"notified",
	"served",
]);
export const businesses = pgTable("businesses", {
	id: uuid("id").defaultRandom().primaryKey(),
	name: varchar("name", { length: 120 }).notNull(),
	slug: varchar("slug", { length: 80 }).notNull().unique(),
	/** Segmento do negócio: beauty, barber, dental, medical, auto_detailing,
	 *  pet_grooming, veterinary, mechanic, other. Define preset visual/serviços no app. */
	businessType: varchar("business_type", { length: 30 })
		.notNull()
		.default("beauty"),
	timezone: varchar("timezone", { length: 40 })
		.notNull()
		.default("America/Sao_Paulo"),
	subscriptionStatus: varchar("subscription_status", { length: 20 })
		.notNull()
		// fim da gratuidade (SPEC v1.0.0): novo business nasce 'incomplete';
		// 'pilot' = grupo legado marcado pela migration 0029
		.default("incomplete"),
	trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }),
	// 0045 (SPEC-metrics-dashboard ADR-M4): quando o subscription_status
	// mudou pela última vez. NULL = transição desconhecida (pré-carimbo).
	subscriptionStatusChangedAt: timestamp("subscription_status_changed_at", {
		withTimezone: true,
	}),
	// RF-08: Google Calendar do business (refresh token OAuth, 1 prof/MVP)
	gcalRefreshToken: text("gcal_refresh_token"),
	gcalConnectedAt: timestamp("gcal_connected_at", { withTimezone: true }),
	logoData: customType<{ data: Buffer; driverData: Buffer }>({
		dataType() {
			return "bytea";
		},
	})("logo_data"),
	logoMime: varchar("logo_mime", { length: 40 }),
	logoUpdatedAt: timestamp("logo_updated_at", { withTimezone: true }),
	// B15: add-on WhatsApp Pro (Cloud API da Meta) — flag OFF por default;
	// base grátis (wa.me deep link) não depende destes campos.
	whatsappProEnabled: boolean("whatsapp_pro_enabled").notNull().default(false),
	whatsappPhoneNumberId: varchar("whatsapp_phone_number_id", { length: 64 }),
	trialReminderSentAt: timestamp("trial_reminder_sent_at", {
		withTimezone: true,
	}),
	// Billing Asaas (RF-14): ids de integração. NULL = nunca assinou.
	// O webhook (Fase B) usa asaas_customer_id pra achar o business.
	asaasCustomerId: varchar("asaas_customer_id", { length: 64 }),
	asaasSubscriptionId: varchar("asaas_subscription_id", { length: 64 }),
	// 0040: plano contratado. paid_until NULL = sem validade conhecida (legado).
	plan: varchar("plan", { length: 10 }).$type<"monthly" | "annual">(),
	paidUntil: timestamp("paid_until", { withTimezone: true }),
	planPriceCents: integer("plan_price_cents"),
	planRegularCents: integer("plan_regular_cents"),
	// meses com preço promocional; NULL = não acaba (ou já voltou ao normal)
	promoCycles: integer("promo_cycles"),
	// cobrança/parcelamento do plano anual no Asaas
	annualRef: varchar("annual_ref", { length: 64 }),
	annualInstallments: integer("annual_installments"),
	// 0041: link de promoção que originou a cobrança atual
	promoLinkId: uuid("promo_link_id"),
	// Endereço (F1, migration 0013): onde o atendimento acontece — mostrado
	// na página pública de booking. Campos separados pra futura integração
	// com mapas/rota. Todos opcionais (business online/externo não tem).
	addressStreet: varchar("address_street", { length: 200 }),
	addressNumber: varchar("address_number", { length: 20 }),
	addressDistrict: varchar("address_district", { length: 80 }),
	addressCity: varchar("address_city", { length: 80 }),
	addressState: varchar("address_state", { length: 2 }),
	addressZip: varchar("address_zip", { length: 9 }),
	// Cor do tema (identidade visual) "#RRGGBB"; null = cor do segmento (0019)
	themeColor: varchar("theme_color", { length: 7 }),
	// 0020: folga padrão entre atendimentos (min). 0 = sem folga.
	bufferMin: integer("buffer_min").notNull().default(0),
	// 0026: 'independent' (padrão) | 'aggregator' (reúne profissionais)
	accountKind: varchar("account_kind", { length: 20 })
		.notNull()
		.default("independent"),
	// Admin MVP (0027): tenant técnico interno (AGENVA Platform) — excluído
	// da listagem admin. Suspensão é estado próprio, não billing.
	isPlatformInternal: boolean("is_platform_internal").notNull().default(false),
	suspendedAt: timestamp("suspended_at", { withTimezone: true }),
	suspendedByUserId: uuid("suspended_by_user_id"),
	suspensionReason: text("suspension_reason"),
	// 0026: código "E-XXXXXXXX" — gerado na 1ª promoção a agregador
	aggregatorCode: varchar("aggregator_code", { length: 12 }).unique(),
	// 0031: recebimento online (subconta Asaas). Chave sempre CIFRADA.
	asaasSubAccountId: varchar("asaas_sub_account_id", { length: 64 }),
	asaasSubWalletId: varchar("asaas_sub_wallet_id", { length: 64 }),
	asaasSubApiKeyEnc: text("asaas_sub_api_key_enc"),
	// none | pending | approved | rejected
	asaasSubStatus: varchar("asaas_sub_status", { length: 20 })
		.notNull()
		.default("none"),
	asaasSubUpdatedAt: timestamp("asaas_sub_updated_at", { withTimezone: true }),
	// 0032: 'subaccount' (criada pelo Agenva) | 'connected' (conta própria)
	asaasSubMode: varchar("asaas_sub_mode", { length: 20 })
		.notNull()
		.default("subaccount"),
	asaasSubWebhookId: varchar("asaas_sub_webhook_id", { length: 64 }),
	createdAt: timestamp("created_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});

export const users = pgTable(
	"users",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id),
		// Auth Firebase: uid imutável do Firebase Auth (email/senha ou Google)
		firebaseUid: varchar("firebase_uid", { length: 128 }).notNull().unique(),
		email: varchar("email", { length: 200 }).notNull(),
		name: varchar("name", { length: 120 }).notNull(),
		phone: varchar("phone", { length: 20 }),
		role: userRoleEnum("role").notNull().default("owner"),
		// 0026: código "P-XXXXXXXX" (DEFAULT gen_agenva_code no banco)
		proCode: varchar("pro_code", { length: 12 })
			.notNull()
			.unique()
			.default(sql`gen_agenva_code('P-')`),
		// 0044: consentimento LGPD p/ e-mails de reengajamento (inatividade).
		retentionOptIn: boolean("retention_opt_in").notNull().default(false),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [index("users_business_idx").on(t.businessId)],
);

export const services = pgTable(
	"services",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id),
		name: varchar("name", { length: 120 }).notNull(),
		durationMin: integer("duration_min").notNull(),
		priceCents: integer("price_cents").notNull(),
		// 0021: kit (combo) — itens em service_kit_items
		isKit: boolean("is_kit").notNull().default(false),
		// 0022: kit oculto montado na hora (vários serviços num agendamento)
		adhoc: boolean("adhoc").notNull().default(false),
		archivedAt: timestamp("archived_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [index("services_business_idx").on(t.businessId)],
);

/** 0021: itens de um kit (combo) de serviços. kit_id e service_id → services. */
export const serviceKitItems = pgTable(
	"service_kit_items",
	{
		kitId: uuid("kit_id")
			.notNull()
			.references(() => services.id),
		serviceId: uuid("service_id")
			.notNull()
			.references(() => services.id),
		position: integer("position").notNull().default(0),
	},
	(t) => [
		primaryKey({ columns: [t.kitId, t.serviceId] }),
		index("service_kit_items_service_idx").on(t.serviceId),
	],
);

export const clients = pgTable(
	"clients",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id),
		name: varchar("name", { length: 120 }).notNull(),
		phoneE164: varchar("phone_e164", { length: 20 }).notNull(),
		email: varchar("email", { length: 200 }),
		birthday: date("birthday"),
		notes: text("notes"),
		// Cadastro completo (migration 0018) — tudo opcional.
		// RF-S1 (SPEC-seguranca-lgpd): CPF REMOVIDO do MVP (art.6º III —
		// minimização). Migration 0044 dropa a coluna; a API ignora o campo
		// em payloads antigos (deprecação silenciosa p/ APK legado).
		nickname: varchar("nickname", { length: 60 }),
		referralSource: varchar("referral_source", { length: 20 }),
		marketingConsent: boolean("marketing_consent").notNull().default(false),
		addressZip: varchar("address_zip", { length: 8 }),
		addressStreet: varchar("address_street", { length: 200 }),
		addressNumber: varchar("address_number", { length: 20 }),
		addressComplement: varchar("address_complement", { length: 80 }),
		addressDistrict: varchar("address_district", { length: 80 }),
		addressCity: varchar("address_city", { length: 80 }),
		addressState: varchar("address_state", { length: 2 }),
		// 0023: 'app' (prestador cadastrou) | 'public_link' (agendamento online)
		origin: varchar("origin", { length: 20 }).notNull().default("app"),
		// Soft-delete (LGPD: purge real via endpoint dedicado)
		deletedAt: timestamp("deleted_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [index("clients_business_phone_idx").on(t.businessId, t.phoneE164)],
);

export const workingHours = pgTable(
	"working_hours",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id),
		weekday: integer("weekday").notNull(), // 0=dom .. 6=sáb
		startTime: time("start_time").notNull(),
		endTime: time("end_time").notNull(),
	},
	(t) => [index("working_hours_user_idx").on(t.userId, t.weekday)],
);

export const appointments = pgTable(
	"appointments",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id),
		clientId: uuid("client_id")
			.notNull()
			.references(() => clients.id),
		serviceId: uuid("service_id")
			.notNull()
			.references(() => services.id),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id),
		startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
		endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
		// 0020: folga após o atendimento (min) e fim do período ocupado
		// (ends_at + buffer_min). occupied_until é preenchido por trigger no
		// banco — nunca escrever direto; é o fim do range do EXCLUDE.
		bufferMin: integer("buffer_min").notNull().default(0),
		occupiedUntil: timestamp("occupied_until", { withTimezone: true }),
		status: appointmentStatusEnum("status").notNull().default("pending"),
		source: appointmentSourceEnum("source").notNull().default("app"),
		// Observações do prestador (privadas). Migration 0017.
		notes: text("notes"),
		canceledReason: text("canceled_reason"),
		canceledAt: timestamp("canceled_at", { withTimezone: true }),
		// F2 (migration 0014): push de lembrete já enviado (idempotência do job)
		reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
		// RF-08: id do evento espelhado no Google Calendar do business
		gcalEventId: text("gcal_event_id"),
		createdByUserId: uuid("created_by_user_id").references(() => users.id),
		// 0027: valor cobrado no atendimento (snapshot do preço na criação;
		// editável — desconto/acréscimo). Bloqueio = 0.
		priceCents: integer("price_cents").notNull().default(0),
		// 0026: agendamento feito pelo link de um agregador (NULL = próprio)
		aggregatorBusinessId: uuid("aggregator_business_id").references(
			() => businesses.id,
			{ onDelete: "set null" },
		),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		index("appointments_business_start_idx").on(t.businessId, t.startsAt),
		// NÚCLEO DO NEGÓCIO: impossível sobrepor agendamentos ativos do mesmo
		// profissional no mesmo business. Cancelado/noshow liberam o slot.
		uniqueIndex("appointments_no_overlap_idx")
			.on(
				t.businessId,
				t.userId,
				sql`tstzrange(${t.startsAt}, ${t.occupiedUntil})`,
			)
			.where(sql`status IN ('pending', 'confirmed')`),
	],
);

export const transactions = pgTable(
	"transactions",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id),
		type: transactionTypeEnum("type").notNull(),
		amountCents: integer("amount_cents").notNull(),
		category: varchar("category", { length: 60 }).notNull(),
		appointmentId: uuid("appointment_id").references(() => appointments.id),
		occurredAt: timestamp("occurred_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		notes: text("notes"),
		// 0027: livro-caixa (módulo de finanças, F1)
		// pix | cash | debit | credit | payment_link | other
		paymentMethod: varchar("payment_method", { length: 20 }),
		// parcelamento no crédito, informativo (1..12)
		installments: integer("installments").notNull().default(1),
		// payment | deposit (sinal) | expense | cash_in | cash_out
		kind: varchar("kind", { length: 20 }).notNull().default("payment"),
		clientId: uuid("client_id").references(() => clients.id),
		createdByUserId: uuid("created_by_user_id").references(() => users.id),
		// estorno: lançamento anulado sai de todos os cálculos, nunca é apagado
		voidedAt: timestamp("voided_at", { withTimezone: true }),
		// 0028: caixa aberto no momento do lançamento (null = sem caixa)
		cashSessionId: uuid("cash_session_id").references(() => cashSessions.id),
		// 0028: false = despesa a pagar (vencimento em due_at)
		paid: boolean("paid").notNull().default(true),
		dueAt: timestamp("due_at", { withTimezone: true }),
		// 0030: nº do comprovante (sequencial por negócio, na 1ª emissão)
		receiptNumber: integer("receipt_number"),
		// 0031: pagamento Asaas que gerou o lançamento (idempotência)
		asaasPaymentId: varchar("asaas_payment_id", { length: 64 }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		index("transactions_business_occurred_idx").on(t.businessId, t.occurredAt),
		index("transactions_appointment_idx")
			.on(t.appointmentId)
			.where(sql`voided_at IS NULL`),
		index("transactions_cash_session_idx")
			.on(t.cashSessionId)
			.where(sql`voided_at IS NULL`),
		uniqueIndex("transactions_asaas_payment_uq")
			.on(t.asaasPaymentId)
			.where(sql`asaas_payment_id IS NOT NULL`),
		uniqueIndex("transactions_receipt_number_uq")
			.on(t.businessId, t.receiptNumber)
			.where(sql`receipt_number IS NOT NULL`),
		index("transactions_business_type_idx").on(
			t.businessId,
			t.type,
			t.occurredAt,
		),
	],
);

/** 0028: caixa diário (módulo de finanças, F2). 1 aberto por negócio. */
export const cashSessions = pgTable(
	"cash_sessions",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		openedBy: uuid("opened_by")
			.notNull()
			.references(() => users.id),
		openedAt: timestamp("opened_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		openingCents: integer("opening_cents").notNull().default(0),
		closedBy: uuid("closed_by").references(() => users.id),
		closedAt: timestamp("closed_at", { withTimezone: true }),
		countedCents: integer("counted_cents"),
		// esperado em dinheiro, congelado no fechamento
		expectedCents: integer("expected_cents"),
		notes: text("notes"),
	},
	(t) => [
		uniqueIndex("cash_sessions_one_open_idx")
			.on(t.businessId)
			.where(sql`closed_at IS NULL`),
		index("cash_sessions_business_opened_idx").on(t.businessId, t.openedAt),
	],
);

/** 0031: cobrança por link (Asaas, subconta do negócio). */
export const charges = pgTable(
	"charges",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		appointmentId: uuid("appointment_id")
			.notNull()
			.references(() => appointments.id),
		asaasPaymentId: varchar("asaas_payment_id", { length: 64 })
			.notNull()
			.unique(),
		amountCents: integer("amount_cents").notNull(),
		// pending | paid | overdue | canceled | refunded
		status: varchar("status", { length: 20 }).notNull().default("pending"),
		invoiceUrl: text("invoice_url"),
		dueDate: date("due_date").notNull(),
		transactionId: uuid("transaction_id").references(() => transactions.id),
		createdBy: uuid("created_by").references(() => users.id),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [index("charges_appointment_idx").on(t.appointmentId)],
);

/** 0029: meta mensal de faturamento (módulo de finanças, F3). */
export const financialGoals = pgTable(
	"financial_goals",
	{
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		// 1º dia do mês ("YYYY-MM-01")
		month: date("month").notNull(),
		targetCents: integer("target_cents").notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.businessId, t.month] })],
);

export const loyaltyPrograms = pgTable("loyalty_programs", {
	id: uuid("id").defaultRandom().primaryKey(),
	businessId: uuid("business_id")
		.notNull()
		.references(() => businesses.id),
	serviceId: uuid("service_id")
		.notNull()
		.references(() => services.id),
	visitsRequired: integer("visits_required").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});

export const loyaltyCards = pgTable(
	"loyalty_cards",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		programId: uuid("program_id")
			.notNull()
			.references(() => loyaltyPrograms.id),
		clientId: uuid("client_id")
			.notNull()
			.references(() => clients.id),
		visits: integer("visits").notNull().default(0),
	},
	(t) => [
		uniqueIndex("loyalty_cards_program_client_uq").on(t.programId, t.clientId),
	],
);

export const messageTemplates = pgTable("message_templates", {
	id: uuid("id").defaultRandom().primaryKey(),
	businessId: uuid("business_id")
		.notNull()
		.references(() => businesses.id),
	kind: messageTemplateKindEnum("kind").notNull(),
	body: text("body").notNull(),
});

export const subscriptions = pgTable("subscriptions", {
	id: uuid("id").defaultRandom().primaryKey(),
	businessId: uuid("business_id")
		.notNull()
		.references(() => businesses.id),
	platform: varchar("platform", { length: 20 }).notNull(), // play | stripe
	externalId: varchar("external_id", { length: 200 }).notNull(),
	status: varchar("status", { length: 20 }).notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true }),
});

/**
 * Extensões 2026-09-16 (migrations 0005/0006):
 * logo do estabelecimento, lembrete de trial e tokens FCM por device.
 */
export const businessesWithLogo = businesses;

/**
 * F5 (migration 0016): lista de espera — cliente deixa whatsapp e o dia
 * desejado; quando o prestador cancela, a rota de cancelamento consulta
 * quem espera por aquele dia e notifica (push/WhatsApp).
 */
export const waitlist = pgTable(
	"waitlist",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		clientId: uuid("client_id")
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		desiredDate: date("desired_date").notNull(),
		phoneE164: varchar("phone_e164", { length: 20 }).notNull(),
		status: waitlistStatusEnum("status").notNull().default("waiting"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [index("waitlist_date_idx").on(t.desiredDate, t.status)],
);

/**
 * F3 (migration 0015): bloqueios de agenda — almoço, feriado, férias.
 * Janela em que o profissional não aceita agendamentos mesmo dentro
 * do expediente. Slots públicos consultam esta tabela via NOT EXISTS.
 */
export const timeOffs = pgTable(
	"time_offs",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		reason: varchar("reason", { length: 120 }),
		startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
		endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		index("time_offs_user_start_idx").on(t.userId, t.startsAt),
		sql`CONSTRAINT time_offs_range_ck CHECK (ends_at > starts_at)`,
	],
);

export const deviceTokens = pgTable("device_tokens", {
	id: uuid("id").defaultRandom().primaryKey(),
	userId: uuid("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	fcmToken: text("fcm_token").notNull().unique(),
	platform: varchar("platform", { length: 10 }).notNull(), // android | ios
	createdAt: timestamp("created_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});

/**
 * 0024: central de notificações — todo push pro prestador fica guardado
 * (sino + lista no app). read_at NULL = não lida.
 */
export const notifications = pgTable(
	"notifications",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		type: varchar("type", { length: 30 }).notNull(),
		title: varchar("title", { length: 200 }).notNull(),
		body: text("body").notNull().default(""),
		data: jsonb("data").$type<Record<string, string>>(),
		readAt: timestamp("read_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [index("notifications_user_created_idx").on(t.userId, t.createdAt)],
);

/**
 * 0026: vínculo agregador ↔ profissional (docs/plano-agregador.md).
 * status: pending | active | rejected | canceled | ended (nunca apaga).
 * requested_by: quem pediu — o OUTRO lado é quem aprova.
 */
export const professionalLinks = pgTable(
	"professional_links",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		aggregatorBusinessId: uuid("aggregator_business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		professionalUserId: uuid("professional_user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		status: varchar("status", { length: 20 }).notNull().default("pending"),
		requestedBy: varchar("requested_by", { length: 20 }).notNull(),
		showOnLink: boolean("show_on_link").notNull().default(true),
		position: integer("position").notNull().default(0),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		respondedAt: timestamp("responded_at", { withTimezone: true }),
		endedAt: timestamp("ended_at", { withTimezone: true }),
	},
	(t) => [
		uniqueIndex("professional_links_live_uq")
			.on(t.aggregatorBusinessId, t.professionalUserId)
			.where(sql`status IN ('pending', 'active')`),
		index("professional_links_professional_idx").on(t.professionalUserId),
	],
);

/**
 * Sistema de chamados (0036 — SPEC-tickets-mvp). Assinante abre pelo site,
 * staff responde no painel. RLS fail-closed como toda tabela public.
 */
export const supportTickets = pgTable(
	"support_tickets",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		protocolNumber: varchar("protocol_number", { length: 20 }).notNull(),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		subject: varchar("subject", { length: 140 }).notNull(),
		// QA F3: body espelhado do seed (RF-01 modela coluna em support_tickets)
		body: varchar("body", { length: 2000 }).notNull().default(""),
		status: varchar("status", { length: 20 }).notNull().default("open"),
		createdByUserId: uuid("created_by_user_id")
			.notNull()
			.references(() => users.id),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		index("support_tickets_status_created_idx").on(t.status, t.createdAt),
		index("support_tickets_business_idx").on(t.businessId, t.createdAt),
		uniqueIndex("support_tickets_protocol_uq").on(t.protocolNumber),
	],
);

export const supportTicketMessages = pgTable(
	"support_ticket_messages",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		ticketId: uuid("ticket_id")
			.notNull()
			.references(() => supportTickets.id, { onDelete: "cascade" }),
		authorRole: varchar("author_role", { length: 20 }).notNull(),
		authorUserId: uuid("author_user_id").references(() => users.id),
		body: varchar("body", { length: 2000 }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		index("support_ticket_messages_ticket_idx").on(t.ticketId, t.createdAt),
	],
);

/**
 * Admin MVP (0027 — SPEC-admin): log de auditoria append-only.
 * A API somente INSERT; o banco rejeita UPDATE/DELETE via trigger
 * (admin_audit_log_append_only, migration 0033_platform_admin.sql).
 * metadata guarda apenas diff seguro — nunca token, CPF ou segredo.
 */
export const adminAuditLog = pgTable(
	"admin_audit_log",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		whoUserId: uuid("who_user_id").notNull(),
		what: varchar("what", { length: 80 }).notNull(),
		targetType: varchar("target_type", { length: 40 }).notNull(),
		targetId: uuid("target_id").notNull(),
		metadata: jsonb("metadata").notNull().default({}),
		occurredAt: timestamp("occurred_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		ip: varchar("ip", { length: 64 }).notNull(),
	},
	(t) => [
		index("admin_audit_log_occurred_idx").on(t.occurredAt),
		index("admin_audit_log_target_idx").on(t.targetType, t.targetId),
		index("admin_audit_log_who_idx").on(t.whoUserId, t.occurredAt),
	],
);

/** 0040: preços padrão e juros do parcelamento (linha única). */
export const billingSettings = pgTable("billing_settings", {
	id: integer("id").primaryKey().default(1),
	monthlyCents: integer("monthly_cents").notNull(),
	annualCents: integer("annual_cents").notNull(),
	installmentRates: jsonb("installment_rates")
		.$type<Record<string, number>>()
		.notNull()
		.default({}),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});

/** 0040: promoções (só uma vale por vez — a API recusa datas cruzadas). */
export const billingPromotions = pgTable("billing_promotions", {
	id: uuid("id").defaultRandom().primaryKey(),
	name: varchar("name", { length: 80 }).notNull(),
	message: varchar("message", { length: 120 }).notNull(),
	monthlyCents: integer("monthly_cents"),
	annualCents: integer("annual_cents"),
	monthlyCycles: integer("monthly_cycles"),
	startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
	endsAt: timestamp("ends_at", { withTimezone: true }),
	enabled: boolean("enabled").notNull().default(false),
	createdAt: timestamp("created_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});

/** 0040: cobranças da assinatura já vistas (avisos repetidos não somam). */
export const billingPayments = pgTable("billing_payments", {
	asaasPaymentId: varchar("asaas_payment_id", { length: 64 }).primaryKey(),
	businessId: uuid("business_id")
		.notNull()
		.references(() => businesses.id, { onDelete: "cascade" }),
	plan: varchar("plan", { length: 10 }).$type<"monthly" | "annual">().notNull(),
	ref: varchar("ref", { length: 64 }).notNull(),
	status: varchar("status", { length: 12 })
		.$type<"paid" | "overdue" | "refunded">()
		.notNull(),
	valueCents: integer("value_cents"),
	dueDate: date("due_date"),
	/** 0043: segundos que este pagamento somou ao acesso (NULL = antigo). */
	addedSecs: integer("added_secs"),
	createdAt: timestamp("created_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});

/** 0040: avisos de vencimento já enviados. */
export const billingNotices = pgTable(
	"billing_notices",
	{
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		paidUntil: timestamp("paid_until", { withTimezone: true }).notNull(),
		step: integer("step").notNull(),
		sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.businessId, t.paidUntil, t.step] })],
);

/** 0044: carimbos de retenção já enviados (trial/inactive/churn). */
export const retentionNotices = pgTable(
	"retention_notices",
	{
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		kind: varchar("kind", { length: 12 })
			.$type<"trial" | "inactive" | "churn">()
			.notNull(),
		ref: varchar("ref", { length: 10 }).notNull(),
		step: integer("step").notNull(),
		sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.businessId, t.kind, t.ref, t.step] })],
);

/** 0041: link de promoção avulsa, com plano e preço próprios. */
export const promoLinks = pgTable("promo_links", {
	id: uuid("id").defaultRandom().primaryKey(),
	code: varchar("code", { length: 12 }).notNull().unique(),
	name: varchar("name", { length: 80 }).notNull(),
	message: varchar("message", { length: 120 }).notNull(),
	plan: varchar("plan", { length: 10 }).$type<"monthly" | "annual">().notNull(),
	priceCents: integer("price_cents").notNull(),
	monthlyCycles: integer("monthly_cycles"),
	allowInstallments: boolean("allow_installments").notNull().default(false),
	// 0042: NULL = até 12x; sem juros ignora a tabela geral
	maxInstallments: integer("max_installments"),
	interestFree: boolean("interest_free").notNull().default(false),
	emails: jsonb("emails").$type<string[]>().notNull().default([]),
	maxPaid: integer("max_paid"),
	startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
	endsAt: timestamp("ends_at", { withTimezone: true }),
	enabled: boolean("enabled").notNull().default(false),
	createdAt: timestamp("created_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});

/** 0041: cada conta que abriu o link, foi pagar e pagou. */
export const promoLinkUses = pgTable(
	"promo_link_uses",
	{
		linkId: uuid("link_id")
			.notNull()
			.references(() => promoLinks.id, { onDelete: "cascade" }),
		businessId: uuid("business_id")
			.notNull()
			.references(() => businesses.id, { onDelete: "cascade" }),
		openedAt: timestamp("opened_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		checkoutAt: timestamp("checkout_at", { withTimezone: true }),
		paidAt: timestamp("paid_at", { withTimezone: true }),
	},
	(t) => [primaryKey({ columns: [t.linkId, t.businessId] })],
);

/** 0048 — SEC-01: state OAuth GCAL de uso único.
 * sha256 do state como PK (vazamento do banco não permite forjar); TTL de
 * 10 min; `used_at` marca consumo único atômico. */
export const gcalOAuthStates = pgTable("gcal_oauth_states", {
	stateHash: text("state_hash").primaryKey(),
	userId: uuid("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
	usedAt: timestamp("used_at", { withTimezone: true }),
	createdAt: timestamp("created_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
});
