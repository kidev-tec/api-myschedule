/**
 * Cria o espelho (business + user) de uma conta do Firebase no Postgres.
 *
 * Usado pelo POST /auth/sync e pelo GET /me: o app 2.1.1 pula o sync no
 * cadastro e só chama /me — sem isto a conta ficava presa em "usuário não
 * sincronizado". Idempotente e seguro com chamadas simultâneas.
 */
import { and, eq, sql } from "drizzle-orm";
import { getAuth } from "firebase-admin/auth";
import type { Db } from "../db/connection.js";
import { businesses, users } from "../db/schema.js";
import { newAccountTrial } from "../domain/access.js";
import type { AuthUser } from "../middleware/auth.js";

/** Chave do lock que põe os cadastros em fila (valor arbitrário e fixo). */
const SIGNUP_LOCK = 7_210_211;
const DEFAULT_NAME = "Profissional";

export function slugify(name: string): string {
	return (
		name
			.normalize("NFD")
			.replace(/[̀-ͯ]/g, "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/(^-|-$)/g, "")
			.slice(0, 60) || "prof"
	);
}

/**
 * Logo após o cadastro o token ainda não traz o nome (o app grava o nome
 * depois de criar a conta): pergunta ao Firebase. Falha nunca trava o cadastro.
 */
async function firebaseName(uid: string): Promise<string | undefined> {
	try {
		return (await getAuth().getUser(uid)).displayName?.trim();
	} catch {
		return undefined;
	}
}

export async function provisionUser(
	db: Db,
	authUser: AuthUser,
	opts: { name?: string; segment?: string } = {},
) {
	const name = (
		opts.name ||
		authUser.name ||
		(await firebaseName(authUser.uid)) ||
		DEFAULT_NAME
	).slice(0, 80);
	const email = authUser.email ?? "";

	return db.transaction(async (tx) => {
		// Um cadastro por vez: /me e /auth/sync chegam juntos na abertura do app
		// e os dois tentariam criar a mesma conta.
		await tx.execute(sql`SELECT pg_advisory_xact_lock(${SIGNUP_LOCK})`);
		const existing = (
			await tx
				.select()
				.from(users)
				.where(eq(users.firebaseUid, authUser.uid))
				.limit(1)
		)[0];
		if (existing) {
			const business = (
				await tx
					.select()
					.from(businesses)
					.where(eq(businesses.id, existing.businessId))
					.limit(1)
			)[0]!;
			// Perdeu a corrida: não descarta o nome/e-mail que veio agora.
			const fresh = {
				name: opts.name ?? existing.name,
				email: authUser.email ?? existing.email,
			};
			await tx.update(users).set(fresh).where(eq(users.id, existing.id));
			return { user: { ...existing, ...fresh }, business };
		}

		// uid no slug garante unicidade mesmo com nomes iguais
		const slug = `${slugify(name)}-${authUser.uid.toLowerCase()}`.slice(0, 80);

		// Índice 0004 (nome+segmento): se já existir homônimo, sufixa o uid
		// (app renomeia no onboarding via PATCH /me).
		const clash = await tx
			.select({ id: businesses.id })
			.from(businesses)
			.where(
				and(
					sql`lower(btrim(${businesses.name})) = lower(btrim(${name}))`,
					eq(businesses.businessType, opts.segment ?? "beauty"),
				),
			)
			.limit(1);
		const bizName =
			clash.length > 0 ? `${name} · ${authUser.uid}`.slice(0, 120) : name;

		// INSERT..RETURNING nunca é vazio no Postgres
		const business = (
			await tx
				.insert(businesses)
				.values({
					name: bizName,
					slug,
					...(opts.segment ? { businessType: opts.segment } : {}),
					// conta nova: 7 dias de degustação, depois só assinando
					...newAccountTrial(),
					// 0044: nascimento do status (SPEC-metrics ADR-M4)
					subscriptionStatusChangedAt: new Date(),
				})
				.returning()
		)[0]!;
		const user = (
			await tx
				.insert(users)
				.values({
					businessId: business.id,
					firebaseUid: authUser.uid,
					email,
					name,
					role: "owner",
				})
				.returning()
		)[0]!;
		return { user, business };
	});
}
