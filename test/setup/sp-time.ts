/**
 * DATA-01 (t_f1abc936): horários de parede em America/Sao_Paulo.
 *
 * O banco grava businesses.timezone DEFAULT 'America/Sao_Paulo' e a checagem
 * de jornada no POST interpreta o timestamp nesse fuso. Testes que constroem
 * slots com Date#setHours dependem do TZ do RUNNER (CI = UTC → 09:00 UTC =
 * 06:00 SP → falso "fora da jornada"). Estes helpers fixam o wall-clock em SP.
 *
 * Brasil não tem DST desde 2019 → offset fixo -03:00.
 */

export const SP_TZ = "America/Sao_Paulo";

/** YYYY-MM-DD da data (instante) vista em America/Sao_Paulo. */
export function spYmd(d: Date): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: SP_TZ,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(d);
}

/** Weekday (0=dom) da data de parede SP — meiodia, sem ambiguidade de DST. */
export function spWeekday(ymd: string): number {
	return new Date(`${ymd}T12:00:00-03:00`).getUTCDay();
}

/** Date com wall-clock SP = yymd hh:mm (0-based weekday segue spWeekday). */
export function spAt(ymd: string, hour: number, minute = 0): Date {
	return new Date(
		`${ymd}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00-03:00`,
	);
}
