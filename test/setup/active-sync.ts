/**
 * Helper de teste — fim da gratuidade (SPEC v1.0.0).
 *
 * Com o trial extinto, todo usuário criado pelo /v1/auth/sync nasce
 * 'incomplete' (bloqueado para escrita). Os testes de domínio (agendamentos,
 * clientes, serviços…) testam regra de negócio, não o paywall — o paywall
 * tem suíte própria (paywall.test.ts, onboarding-clients, billing).
 *
 * createAppActive = createApp + interceptação do POST /auth/sync com sucesso
 * (201): ativa o business recém-criado ('active') direto no banco de teste —
 * o equivalente centralizado ao `update businesses set subscription_status
 * = 'active'` que cada suíte faria depois do sync.
 *
 * Testes do paywall NÃO são afetados: eles sobrescrevem o status DEPOIS do
 * sync (SQL próprio) para montar o cenário bloqueado.
 *
 * Só existe em test/; produção nunca importa este arquivo.
 */
import postgres from "postgres";
import { createApp } from "../../src/app.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:dev@localhost:5433/minha_agenda_dev";

// biome-ignore lint/suspicious/noExplicitAny: espelha a assinatura do createApp
export function createAppActive(opts: any) {
	const app = createApp(opts);
	const sql = postgres(DATABASE_URL, { max: 1 });
	const appRequest = app as unknown as {
		request: (path: string, init?: unknown) => Promise<Response>;
	};
	const originalRequest = appRequest.request.bind(app);
	appRequest.request = async (path: string, init?: unknown) => {
		const res = await originalRequest(path, init);
		if (
			path === "/v1/auth/sync" &&
			(init as { method?: string })?.method === "POST" &&
			res.status === 201
		) {
			try {
				const body = (await res.clone().json()) as {
					user?: { firebaseUid?: string };
				};
				const uid = body.user?.firebaseUid;
				if (uid) {
					await sql`UPDATE businesses SET subscription_status = 'active'
						WHERE subscription_status = 'incomplete'
						AND id IN (SELECT business_id FROM users WHERE firebase_uid = ${uid})`;
				}
			} catch {
				/* best-effort: testes específicos do sync validam o próprio corpo */
			}
		}
		return res;
	};
	return app;
}
