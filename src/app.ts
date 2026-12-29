/**
 * App Hono principal — monta rotas + middleware.
 * index.ts (entrypoint) só cuida do serve() e do env.
 */

import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { adminCors } from "./middleware/admin-cors.js";
import {
	clientIp,
	requirePlatformAdminFactory,
	requireTenantActiveFactory,
} from "./middleware/admin-guard.js";
import { firebaseAuthMiddleware } from "./middleware/auth.js";
import { requireWritableFactory } from "./middleware/paywall.js";
import { adminRoutes } from "./routes/admin.js";
import { adminBillingRoutes } from "./routes/admin-billing.js";
import { adminPromoLinkRoutes } from "./routes/admin-promo-links.js";
import { appointmentRoutes } from "./routes/appointments.js";
import { asaasSubaccountWebhookRoutes } from "./routes/asaas-subaccount-webhook.js";
import { asaasWebhookRoutes } from "./routes/asaas-webhook.js";
import { authSyncRoutes } from "./routes/auth-sync.js";
import { billingRoutes } from "./routes/billing.js";
import { billingDailyRoutes } from "./routes/billing-daily.js";
import { clientsRoutes } from "./routes/clients.js";
import { crmRetentionRoutes } from "./routes/crm-retention.js";
import { docsRoutes } from "./routes/docs.js";
import { emailPrefRoutes } from "./routes/email-pref.js";
import { financeRoutes } from "./routes/finance.js";
import { financeCashRoutes } from "./routes/finance-cash.js";
import { financeCashflowRoutes } from "./routes/finance-cashflow.js";
import { financeExpenseRoutes } from "./routes/finance-expenses.js";
import { financeOnlineRoutes } from "./routes/finance-online.js";
import { financeReportRoutes } from "./routes/finance-reports.js";
import { gcalRoutes } from "./routes/gcal.js";
import {
	deviceRoutes,
	internalRoutes,
	logoRoutes,
} from "./routes/infrastructure.js";
import { notificationRoutes } from "./routes/notifications.js";
import { professionalLinkRoutes } from "./routes/professional-links.js";
import { professionalMetricsRoutes } from "./routes/professional-metrics.js";
import { publicBookingRoutes, rateLimited } from "./routes/public-booking.js";
import { schoolRoutes } from "./routes/school.js";
import { meRoutes, servicesRoutes } from "./routes/services.js";
import { ticketRoutes } from "./routes/tickets.js";
import { timeOffRoutes } from "./routes/time-offs.js";
import { versionRoutes } from "./routes/version.js";
import { waitlistRoutes } from "./routes/waitlist.js";
import { workingHoursRoutes } from "./routes/working-hours.js";
import type { AppEnv } from "./types.js";

export function createApp(opts: {
	databaseUrl: string;
	firebaseProjectId: string;
	firebaseServiceAccountB64?: string;
	corsOrigins?: string;
}) {
	const app = new Hono<AppEnv>();

	// RF-S9 (SPEC-seguranca-lgpd): security headers globais (D2 do ADDENDUM).
	// Apenas os 4 headers do SPEC; defaults extras desligados para não divergir.
	// Caddy não adiciona esses headers (evita duplicata).
	app.use(
		"*",
		secureHeaders({
			xContentTypeOptions: true, // X-Content-Type-Options: nosniff
			xFrameOptions: "DENY",
			referrerPolicy: "strict-origin-when-cross-origin",
			strictTransportSecurity: "max-age=15552000",
			crossOriginEmbedderPolicy: false,
			crossOriginOpenerPolicy: false,
			crossOriginResourcePolicy: false,
			originAgentCluster: false,
			xDownloadOptions: false,
			xPermittedCrossDomainPolicies: false,
			xXssProtection: false,
		}),
	);

	app.get("/health", (c) => c.json({ ok: true, ts: new Date().toISOString() }));

	// CORS do painel admin: antes da auth (preflight vem sem token).
	app.use("/v1/admin/*", adminCors(opts.corsOrigins));

	// RF-S10 (SPEC-seguranca-lgpd, ADR-4): rate limit 60 req/min/IP nas
	// rotas /v1/admin/* NÃO-GET (escrita). Login do painel é Firebase
	// client-side — a API não vê tentativas; o controle real é aqui, antes
	// do guard platform_admin. In-memory (1 instância de container).
	app.use("/v1/admin/*", async (c, next) => {
		if (c.req.method !== "GET") {
			const ip = clientIp(c as never);
			if (rateLimited(`admin:${ip}`, 60, 60_000)) {
				return c.json({ error: "muitas tentativas, aguarde um minuto" }, 429);
			}
		}
		return next();
	});
	// o site também cria a conta e faz a assinatura (o app das lojas não vende)
	for (const path of ["/v1/auth/sync", "/v1/me", "/v1/billing/*"]) {
		app.use(path, adminCors(opts.corsOrigins));
	}

	// Tudo abaixo exige ID token Firebase válido, EXCETO o callback do
	// Google Calendar (Google chama sem ID token; a chamada é autenticada
	// pelo state=uid e o código de autorização de uso único), a logo
	// pública (o link de agendamento carrega a imagem sem conta) e a
	// confirmação do cliente (RF-B02: token HMAC no link do WhatsApp) e o
	// updater (o app checa versão e baixa o APK sem token).
	const publicPaths = [
		"/v1/gcal/callback",
		"/v1/businesses/",
		"/v1/internal/",
		"/v1/p/",
		"/v1/version",
		"/v1/apks/",
		// preços: o site mostra sem login
		"/v1/plans",
	];
	app.use("/v1/*", async (c, next) => {
		if (publicPaths.some((p) => c.req.path.startsWith(p))) {
			return next();
		}
		return firebaseAuthMiddleware(
			opts.firebaseProjectId,
			opts.firebaseServiceAccountB64,
		)(c as never, next);
	});

	// Admin MVP (SPEC-admin): guard platform_admin ANTES do paywall/tenant-guard;
	// /v1/admin/* escapa do paywall comercial e do bloqueio de suspensão.
	const requirePlatformAdmin = requirePlatformAdminFactory(opts.databaseUrl);
	app.use("/v1/admin/*", (c, next) => requirePlatformAdmin(c as never, next));
	app.route("/v1/admin", adminRoutes(opts.databaseUrl));
	app.route("/v1/admin", adminBillingRoutes(opts.databaseUrl));
	app.route("/v1/admin", adminPromoLinkRoutes(opts.databaseUrl));

	// Suspensão (SPEC-admin decisões #5): toda /v1/* autenticada não-admin
	// verifica businesses.suspended_at. Usuário sem espelho no Postgres passa
	// (permite POST /v1/auth/sync criar 1º acesso).
	const requireTenantActive = requireTenantActiveFactory(opts.databaseUrl);
	app.use("/v1/*", (c, next) => requireTenantActive(c as never, next));

	// Paywall (RF-14): sem assinatura → 402 em tudo que escreve.
	// GET /me, /services, /clients etc. continuam abertos (leitura livre);
	// auth-sync é idempotente e precisa sempre passar.
	const requireWritable = requireWritableFactory(opts.databaseUrl);
	// gcal/callback é público por natureza (Google chama sem ID token);
	// autenticação da chamada vem pelo parâmetro state (uid do business).
	const readOnlyPaths = [
		"/v1/auth/sync",
		// LGPD art. 18, VI: excluir a própria conta não depende de assinatura
		"/v1/auth/account",
		"/v1/gcal/callback",
		"/v1/businesses/",
		"/v1/internal/",
		// F5: entrada na lista de espera é pública (vem do link de booking);
		// o cliente não tem conta no app.
		"/v1/p/",
		// updater: público, sem authUser (HEAD do APK também passa)
		"/v1/version",
		"/v1/apks/",
		// marcar notificação como lida não é escrita do negócio: o sino
		// segue funcionando com a conta vencida
		"/v1/notifications",
		// ADR-4 (SPEC v1.0.0): billing é isento do gate — quem precisa pagar
		// é justamente quem está bloqueado; sem isso o checkout devolve 402
		// e o fluxo pago é impossível (deadlock do fim da gratuidade).
		"/v1/billing",
		// ADR-9: registro de token FCM não é escrita de negócio — sem isenção,
		// o login de quem não paga gera 402/banner espúrio no /devices.
		"/v1/devices",
	];
	app.use("/v1/*", async (c, next) => {
		if (
			c.req.method === "GET" ||
			readOnlyPaths.some((p) => c.req.path.startsWith(p))
		) {
			return next();
		}
		return requireWritable(c, next);
	});

	app.route("/v1", authSyncRoutes(opts.databaseUrl));
	app.route("/v1", meRoutes(opts.databaseUrl));
	app.route("/v1", servicesRoutes(opts.databaseUrl));
	app.route("/v1", deviceRoutes(opts.databaseUrl));
	app.route("/v1", timeOffRoutes(opts.databaseUrl));
	app.route("/v1", waitlistRoutes(opts.databaseUrl));
	app.route("/v1", workingHoursRoutes(opts.databaseUrl));
	app.route("/v1", clientsRoutes(opts.databaseUrl));
	app.route("/v1", notificationRoutes(opts.databaseUrl));
	// 0026: vínculos agregador ↔ profissional
	app.route("/v1", professionalLinkRoutes(opts.databaseUrl));
	// Sistema de chamados (SPEC-tickets-mvp): assinante abre/responde, staff
	// responde via /v1/admin/tickets/* (montado no adminRoutes, guard próprio).
	app.route("/v1", ticketRoutes(opts.databaseUrl));
	// módulo de finanças (.planning/financas) — escrita sujeita ao paywall
	app.route("/v1", financeRoutes(opts.databaseUrl));
	app.route("/v1", financeExpenseRoutes(opts.databaseUrl));
	app.route("/v1", financeCashRoutes(opts.databaseUrl));
	app.route("/v1", financeReportRoutes(opts.databaseUrl));
	app.route("/v1", professionalMetricsRoutes(opts.databaseUrl));
	app.route("/v1", crmRetentionRoutes(opts.databaseUrl));
	app.route("/v1", financeCashflowRoutes(opts.databaseUrl));
	app.route("/v1", financeOnlineRoutes(opts.databaseUrl));
	app.route("/v1/appointments", appointmentRoutes(opts.databaseUrl));

	// Logo pública (sem auth — o link de agendamento usa) + rotas internas
	app.route("/v1", logoRoutes(opts.databaseUrl));
	app.route("/v1", internalRoutes(opts.databaseUrl));
	app.route("/v1", billingDailyRoutes(opts.databaseUrl));
	// 0044: unsubscribe 1-click (público — /v1/p/ já está no guard)
	app.route("/v1", emailPrefRoutes(opts.databaseUrl));
	app.route("/v1", schoolRoutes(opts.databaseUrl));

	// Billing Asaas (RF-14) — checkout authed, ISENTO do gate de escrita
	// (ADR-4: quem precisa pagar é quem está bloqueado — ver readOnlyPaths)
	app.route("/v1", billingRoutes(opts.databaseUrl));

	// Webhook do Asaas — público (Asaas não tem Firebase), raiz fora do /v1.
	// Autenticado pelo header asaas-access-token (não pelo middleware Firebase).
	app.route("/", asaasWebhookRoutes(opts.databaseUrl));
	// F5: webhook das subcontas (recebimento online) — público, token próprio
	app.route("/", asaasSubaccountWebhookRoutes(opts.databaseUrl));

	// RF-07 — link público (sem Firebase auth; rotas /p/*)
	app.route("/", publicBookingRoutes(opts.databaseUrl));

	// Updater — versão do app + download do APK (sem auth). Também em /v1:
	// o app monta as URLs a partir de API_BASE_URL (que termina em /v1).
	app.route("/", versionRoutes());
	app.route("/v1", versionRoutes());

	// RF-08 — Google Calendar (authed; callback é público por natureza)
	app.route("/v1", gcalRoutes(opts.databaseUrl));

	// Docs — OpenAPI 3.1 + Scalar UI (público)
	app.route("/", docsRoutes());
	for (const prefix of ["/apks", "/v1/apks"]) {
		app.use(
			`${prefix}/*`,
			serveStatic({
				root: "./public/apks",
				rewriteRequestPath: (p) => p.replace(/^(\/v1)?\/apks/, ""),
			}),
		);
	}

	return app;
}
