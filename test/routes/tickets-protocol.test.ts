import { describe, expect, it, vi } from "vitest";
import { supportTickets } from "../../src/db/schema.js";
import { insertTicketWithProtocol } from "../../src/routes/tickets.js";

function transaction(results: unknown[][]) {
	const returning = vi.fn();
	for (const rows of results) returning.mockResolvedValueOnce(rows);
	const onConflictDoNothing = vi.fn(() => ({ returning }));
	const values = vi.fn((_input: typeof supportTickets.$inferInsert) => ({
		onConflictDoNothing,
	}));
	let sequence = 0;
	const where = vi.fn(async () => [
		{ max: `20300101-${String(++sequence).padStart(5, "0")}` },
	]);
	const tx = {
		select: vi.fn(() => ({ from: vi.fn(() => ({ where })) })),
		insert: vi.fn(() => ({ values })),
	};
	return {
		tx: tx as unknown as Parameters<typeof insertTicketWithProtocol>[0],
		values,
		onConflictDoNothing,
		returning,
	};
}

const input = {
	businessId: "business",
	subject: "Ajuda",
	createdByUserId: "user",
};

describe("protocolo de chamado sob concorrência", () => {
	it("insere sem retry quando o protocolo está disponível", async () => {
		const ticket = { id: "ticket" };
		const db = transaction([[ticket]]);
		expect(await insertTicketWithProtocol(db.tx, input)).toBe(ticket);
		expect(db.returning).toHaveBeenCalledTimes(1);
		expect(db.onConflictDoNothing).toHaveBeenCalledWith({
			target: supportTickets.protocolNumber,
		});
	});

	it("recalcula o protocolo após conflito sem abortar a transação", async () => {
		const ticket = { id: "ticket" };
		const db = transaction([[], [ticket]]);
		expect(await insertTicketWithProtocol(db.tx, input)).toBe(ticket);
		expect(db.values).toHaveBeenCalledTimes(2);
		expect(db.values.mock.calls[0]?.[0]).not.toEqual(
			db.values.mock.calls[1]?.[0],
		);
	});

	it("interrompe após o segundo conflito sem inserir mensagens sem ticket", async () => {
		const db = transaction([[], []]);
		await expect(insertTicketWithProtocol(db.tx, input)).rejects.toThrow(
			"conflito de protocolo",
		);
		expect(db.returning).toHaveBeenCalledTimes(2);
	});
});
