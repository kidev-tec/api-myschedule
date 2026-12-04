/** Lê do banco os preços e promoções configurados no painel (0040). */
import { desc } from "drizzle-orm";
import type { Db } from "../db/connection.js";
import { billingPromotions, billingSettings } from "../db/schema.js";
import { buildPlans } from "../domain/pricing.js";

export async function loadSettings(db: Pick<Db, "select">) {
	// linha única criada pela migration 0040
	return (await db.select().from(billingSettings).limit(1))[0]!;
}

export async function loadPromotions(db: Pick<Db, "select">) {
	return db
		.select()
		.from(billingPromotions)
		.orderBy(desc(billingPromotions.startsAt), desc(billingPromotions.id));
}

export async function loadPlans(db: Pick<Db, "select">) {
	const [settings, promotions] = await Promise.all([
		loadSettings(db),
		loadPromotions(db),
	]);
	return buildPlans(settings, promotions);
}
