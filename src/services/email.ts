/**
 * Adapter de email (Resend). Sem RESEND_API_KEY = modo dev (log only).
 * sendEmail NUNCA lança: email é best-effort e nunca bloqueia a request.
 */

export type EmailPayload = { to: string; subject: string; html: string };

export function isEmailEnabled(): boolean {
	return Boolean(process.env.RESEND_API_KEY);
}

export async function sendEmail(payload: EmailPayload): Promise<void> {
	try {
		if (!isEmailEnabled()) {
			console.log(
				`[email:dev] para=${payload.to} assunto="${payload.subject}"`,
			);
			return;
		}
		const from = process.env.EMAIL_FROM ?? "AGENVA <onboarding@resend.dev>";
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				from,
				to: [payload.to],
				subject: payload.subject,
				html: payload.html,
			}),
		});
		if (!res.ok) {
			console.error("[email] resend respondeu", res.status);
		}
	} catch (e) {
		console.error("[email] envio falhou (ignorado):", e);
	}
}

/** Welcome no primeiro login — nome do negócio personaliza o assunto. */
export function welcomeEmail(name: string): EmailPayload {
	return {
		to: "",
		subject: `Bem-vindo ao AGENVA, ${name}!`,
		html: `<h1>Bem-vindo, ${name}!</h1><p>Sua conta foi criada. Se precisar de ajuda, é só nos chamar.</p>`,
	};
}
