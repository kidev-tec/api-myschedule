/**
 * OpenAPI 3.1 — AGENVA API
 *
 * Escrito à mão de propósito: as rotas usam validação manual (sem
 * zod-openapi), e refatorar 27 rotas pra gerar spec automática não vale o
 * custo agora. Manter este arquivo em sync ao adicionar rota nova — o
 * teste openapi-docs.test.ts garante que toda rota registrada aparece aqui.
 */
export const openApiSpec = {
	openapi: "3.1.0",
	info: {
		title: "AGENVA API",
		version: "1.0.0",
		description:
			"API do AGENVA — agendamento para prestadores de serviço " +
			"(beleza, saúde, etc). Autenticação via Firebase ID token " +
			"(Authorization: Bearer). Paywall: rotas de escrita exigem assinatura " +
			"active/pilot (402 para incomplete/canceled/past_due; pilot com trialEndsAt vencido conta como incomplete). " +
			"Link público /p/:slug é anônimo.",
		contact: {
			name: "Rafael Zendron",
			url: "https://github.com/pianolouvorja",
		},
	},
	servers: [{ url: "http://localhost:3200", description: "dev local" }],
	tags: [
		{ name: "Auth", description: "Sync de usuário Firebase ↔ business" },
		{ name: "Business", description: "Perfil do estabelecimento" },
		{ name: "Services", description: "Catálogo de serviços do prestador" },
		{ name: "Clients", description: "Clientes do prestador" },
		{ name: "Appointments", description: "Agenda do prestador" },
		{
			name: "Finanças",
			description:
				"Recebimentos, contas a receber, despesas, caixa diário, relatórios e metas",
		},
		{
			name: "Professional",
			description:
				"Professional Center: KPIs comerciais/operacionais consolidados do próprio negócio",
		},
		{
			name: "CRM",
			description:
				"CRM & Retention: clientes em risco e inativos para reativação",
		},
		{ name: "WorkingHours", description: "Horário de funcionamento" },
		{
			name: "PublicBooking",
			description: "Agendamento público (link /p/:slug)",
		},
		{ name: "GCal", description: "Espelho Google Calendar do prestador" },
		{ name: "Meta", description: "Health, versão, docs" },
	],
	components: {
		securitySchemes: {
			firebaseAuth: {
				type: "http",
				scheme: "bearer",
				bearerFormat: "JWT",
				description: "Firebase ID token do app (Authorization: Bearer <token>)",
			},
		},
		schemas: {
			Error: {
				type: "object",
				properties: {
					error: { type: "string" },
					hint: { type: "string", description: "Dica de correção (opcional)" },
				},
				required: ["error"],
			},
			Business: {
				type: "object",
				properties: {
					id: { type: "string", format: "uuid" },
					name: { type: "string" },
					slug: {
						type: "string",
						description:
							"Identificador do link público /p/:slug. Único; gerado como <nome-slugificado>-<firebaseUid>.",
					},
					businessType: { type: "string", enum: ["beauty", "health", "other"] },
					subscriptionStatus: {
						type: "string",
						enum: ["active", "pilot", "incomplete", "canceled", "past_due"],
						description:
							"active: pagou · pilot: acesso liberado (degustação até trialEndsAt; sem data = grupo piloto) · " +
							"incomplete: degustação vencida, sem assinatura · " +
							"canceled/past_due: assinatura encerrada/inadimplente",
					},
					trialEndsAt: {
						type: ["string", "null"],
						format: "date-time",
						description:
							"Fim da degustação/cortesia. Só vale com status pilot.",
					},
					gcalConnected: {
						type: "boolean",
						description:
							"true se o prestador conectou o Google Calendar (RF-08)",
					},
				},
			},
			Service: {
				type: "object",
				properties: {
					id: { type: "string", format: "uuid" },
					name: { type: "string" },
					priceCents: {
						type: "integer",
						description: "Preço em centavos (BRL)",
					},
					durationMin: { type: "integer", description: "Duração em minutos" },
					active: { type: "boolean" },
				},
				required: ["name", "priceCents", "durationMin"],
			},
			Client: {
				type: "object",
				properties: {
					id: { type: "string", format: "uuid" },
					name: { type: "string" },
					phone: {
						type: "string",
						description: "E.164 sem + (ex: 5514999999999)",
					},
					notes: { type: "string" },
				},
				required: ["name", "phone"],
			},
			Appointment: {
				type: "object",
				properties: {
					id: { type: "string", format: "uuid" },
					clientId: { type: "string", format: "uuid" },
					serviceId: { type: "string", format: "uuid" },
					startsAt: { type: "string", format: "date-time" },
					endsAt: { type: "string", format: "date-time" },
					status: {
						type: "string",
						enum: ["pending", "confirmed", "done", "cancelled"],
					},
					gcalEventId: {
						type: "string",
						nullable: true,
						description: "ID do evento espelhado no Google Calendar (RF-08)",
					},
				},
			},
			WorkingHours: {
				type: "object",
				description: "Mapa dia-da-semana (0=dom) → janelas de atendimento",
				additionalProperties: {
					type: "array",
					items: {
						type: "object",
						properties: {
							start: { type: "string", example: "09:00" },
							end: { type: "string", example: "18:00" },
						},
					},
				},
			},
		},
	},
	security: [{ firebaseAuth: [] }],
	paths: {
		"/health": {
			get: {
				tags: ["Meta"],
				summary: "Health check",
				security: [],
				responses: { "200": { description: "OK" } },
			},
		},
		"/version": {
			get: {
				tags: ["Meta"],
				summary: "Versão mais recente do app + URL do APK",
				security: [],
				responses: { "200": { description: "Metadados de versão" } },
			},
		},
		"/docs": {
			get: {
				tags: ["Meta"],
				summary: "Esta documentação (Scalar UI)",
				security: [],
				responses: { "200": { description: "HTML — Scalar API Reference" } },
			},
		},
		"/openapi.json": {
			get: {
				tags: ["Meta"],
				summary: "Spec OpenAPI 3.1 desta API",
				security: [],
				responses: {
					"200": {
						description: "JSON",
						content: { "application/json": { schema: { type: "object" } } },
					},
				},
			},
		},
		"/v1/auth/sync": {
			post: {
				tags: ["Auth"],
				summary: "Cria ou reconhece o business do usuário Firebase",
				description:
					"Idempotente. Primeira chamada cria business (slug único = nome-uid) + user " +
					"com 7 dias de degustação (status 'pilot' + trialEndsAt); seguintes retornam o existente. Chamado pelo app " +
					"logo após o login (Google ou e-mail).",
				responses: {
					"200": { description: "Usuário + business" },
					"401": { description: "Token ausente/inválido" },
				},
			},
		},
		"/v1/me": {
			get: {
				tags: ["Business"],
				summary: "Perfil do business do token",
				description:
					"Se a conta do Firebase ainda não existe no banco, cria user + business " +
					"(7 dias de degustação) antes de responder.",
				responses: {
					"200": { description: "Business + slug + status de assinatura" },
					"401": { description: "Não autenticado" },
				},
			},
			patch: {
				tags: ["Business"],
				summary: "Atualiza perfil (nome, businessType, etc)",
				responses: {
					"200": { description: "Atualizado" },
					"400": { description: "Campo inválido" },
					"402": { description: "Assinatura expirada (paywall)" },
				},
			},
		},
		"/v1/services": {
			get: {
				tags: ["Services"],
				summary: "Lista serviços do prestador",
				responses: { "200": { description: "Array de Service" } },
			},
			post: {
				tags: ["Services"],
				summary: "Cria serviço",
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: { $ref: "#/components/schemas/Service" },
						},
					},
				},
				responses: {
					"201": { description: "Criado" },
					"400": { description: "Validação falhou (preço/duração)" },
					"402": { description: "Paywall" },
				},
			},
		},
		"/v1/services/{id}": {
			get: {
				tags: ["Services"],
				summary: "Detalhe do serviço",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "Service" },
					"404": { description: "Não encontrado (ou de outro prestador)" },
				},
			},
			patch: {
				tags: ["Services"],
				summary: "Edita serviço",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				requestBody: {
					content: {
						"application/json": {
							schema: { $ref: "#/components/schemas/Service" },
						},
					},
				},
				responses: {
					"200": { description: "Atualizado" },
					"402": { description: "Paywall" },
					"404": { description: "Não encontrado" },
				},
			},
			delete: {
				tags: ["Services"],
				summary: "Arquiva serviço (soft delete)",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "Arquivado" },
					"402": { description: "Paywall" },
					"404": { description: "Não encontrado" },
				},
			},
		},
		"/v1/clients": {
			get: {
				tags: ["Clients"],
				summary: "Lista clientes",
				responses: { "200": { description: "Array de Client" } },
			},
			post: {
				tags: ["Clients"],
				summary: "Cria cliente",
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: { $ref: "#/components/schemas/Client" },
						},
					},
				},
				responses: {
					"201": { description: "Criado" },
					"400": { description: "Telefone inválido" },
					"402": { description: "Paywall" },
				},
			},
		},
		"/v1/clients/{id}": {
			get: {
				tags: ["Clients"],
				summary: "Detalhe do cliente",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "Client" },
					"404": { description: "Não encontrado" },
				},
			},
			patch: {
				tags: ["Clients"],
				summary: "Edita cliente",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "Atualizado" },
					"404": { description: "Não encontrado" },
				},
			},
			delete: {
				tags: ["Clients"],
				summary: "Remove cliente",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "Removido" },
					"404": { description: "Não encontrado" },
				},
			},
		},
		"/v1/billing/checkout": {
			post: {
				tags: ["Billing"],
				summary: "Cria assinatura Asaas e retorna URL de pagamento",
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: {
								type: "object",
								required: ["cpf_cnpj"],
								properties: {
									cpf_cnpj: {
										type: "string",
										description:
											"CPF (11) ou CNPJ (14) do pagador, com ou sem máscara",
									},
								},
							},
						},
					},
				},
				responses: {
					"201": { description: "invoiceUrl do Asaas" },
					"400": { description: "CPF/CNPJ ausente ou inválido" },
					"402": { description: "Paywall" },
					"409": { description: "Já existe assinatura" },
					"503": { description: "Asaas não configurado ou fora do ar" },
				},
			},
		},
		"/webhooks/asaas": {
			post: {
				tags: ["Billing"],
				summary: "Webhook do Asaas (eventos de pagamento/assinatura)",
				description:
					"Público; autenticado pelo header asaas-access-token. É a única fonte de verdade do subscription_status.",
				parameters: [
					{
						name: "asaas-access-token",
						in: "header",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: {
					"200": { description: "OK (processado ou ignorado)" },
					"401": { description: "Token inválido" },
				},
			},
		},
		"/v1/appointments": {
			get: {
				tags: ["Appointments"],
				summary: "Agenda por período",
				parameters: [
					{
						name: "from",
						in: "query",
						required: true,
						schema: { type: "string", format: "date-time" },
					},
					{
						name: "to",
						in: "query",
						required: true,
						schema: { type: "string", format: "date-time" },
					},
				],
				responses: { "200": { description: "Array de Appointment" } },
			},
			post: {
				tags: ["Appointments"],
				summary: "Cria agendamento",
				responses: {
					"201": { description: "Criado" },
					"400": { description: "Intervalo inválido ou conflito de horário" },
					"402": { description: "Paywall" },
				},
			},
		},
		"/v1/appointments/{id}": {
			patch: {
				tags: ["Appointments"],
				summary: "Confirma / remarca / cancela / conclui",
				description:
					"Mudanças disparam WhatsApp ao cliente e, se o prestador conectou o " +
					"Google Calendar, espelham o evento (criar/atualizar/remover — RF-08). " +
					"Falha de Calendar NUNCA falha o PATCH (fire-and-forget). " +
					"price_cents (0027): valor do atendimento — nunca abaixo do já recebido; pago → 422.",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "Atualizado" },
					"404": { description: "Não encontrado" },
					"402": { description: "Paywall" },
				},
			},
		},
		"/v1/finance/appointments/{id}": {
			get: {
				tags: ["Finanças"],
				summary: "Valor, recebimentos e situação da cobrança do agendamento",
				description:
					"Situação derivada do livro-caixa: none (sem valor) | open | partial | paid. " +
					"Recebimentos estornados aparecem com voided_at e não somam.",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": {
						description:
							"price_cents, paid_cents, balance_cents, payment_status, payments[]",
					},
					"404": { description: "Não encontrado" },
				},
			},
		},
		"/v1/finance/payments": {
			post: {
				tags: ["Finanças"],
				summary: "Registra recebimento (sinal, parcial, quitação ou avulso)",
				description:
					"Body: appointment_id?, client_id?, amount_cents (>0), payment_method " +
					"(pix|cash|debit|credit|payment_link|other), installments? (1–12, só crédito), " +
					"occurred_at?, notes? (≤500). Nunca ultrapassa o saldo (422). " +
					"Pago antes do atendimento ativo = kind deposit (sinal).",
				responses: {
					"201": { description: "{ payment, appointment | null }" },
					"400": { description: "Dados inválidos" },
					"402": { description: "Paywall" },
					"404": { description: "Agendamento/cliente não encontrado" },
					"422": {
						description: "Cancelado, sem valor, já pago ou acima do saldo",
					},
				},
			},
		},
		"/v1/finance/transactions/{id}/void": {
			post: {
				tags: ["Finanças"],
				summary: "Estorna um lançamento (marca voided_at, nunca apaga)",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "{ payment, appointment | null }" },
					"402": { description: "Paywall" },
					"404": { description: "Não encontrado" },
					"409": { description: "Já estornado" },
				},
			},
		},
		"/v1/finance/receivables": {
			get: {
				tags: ["Finanças"],
				summary: "Contas a receber: agendamentos com saldo em aberto",
				description:
					"Status pending/confirmed/done (cancelado e falta fora). Padrão: até +60 dias. " +
					"Totais: total_open_cents, overdue_cents (já realizados), upcoming_cents.",
				parameters: [
					{
						name: "from",
						in: "query",
						schema: { type: "string", format: "date-time" },
					},
					{
						name: "to",
						in: "query",
						schema: { type: "string", format: "date-time" },
					},
					{
						name: "client_id",
						in: "query",
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: { "200": { description: "items[], totais" } },
			},
		},
		"/v1/finance/expenses": {
			get: {
				tags: ["Finanças"],
				summary: "Lista despesas com totais",
				description:
					"Filtros from/to (data da despesa ou vencimento), category, status=paid|pending. Totais: paid_cents, pending_cents, overdue_cents. Estornadas aparecem com voided_at e não somam.",
				parameters: [
					{ name: "from", in: "query", schema: { type: "string" } },
					{ name: "to", in: "query", schema: { type: "string" } },
					{ name: "category", in: "query", schema: { type: "string" } },
					{ name: "status", in: "query", schema: { type: "string" } },
				],
				responses: {
					"200": { description: "items[], totais" },
					"400": { description: "Filtro inválido" },
				},
			},
			post: {
				tags: ["Finanças"],
				summary: "Lança despesa (paga ou a pagar)",
				description:
					"Body: amount_cents, category (materiais|aluguel|taxas|energia_agua|marketing|outros — outros exige notes), paid? (padrão true; paga exige payment_method), date? (pagamento ou vencimento), notes?. Paga em dinheiro com caixa aberto entra no caixa.",
				responses: {
					"201": { description: "{ expense }" },
					"400": { description: "Dados inválidos" },
					"402": { description: "Paywall" },
				},
			},
		},
		"/v1/finance/expenses/{id}/pay": {
			post: {
				tags: ["Finanças"],
				summary: "Paga uma despesa a pagar",
				description: "Body: payment_method, date? (padrão agora).",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "{ expense }" },
					"404": { description: "Não encontrada" },
					"409": { description: "Já paga ou estornada" },
				},
			},
		},
		"/v1/finance/cash/current": {
			get: {
				tags: ["Finanças"],
				summary: "Caixa aberto com o resumo",
				description:
					"esperado = inicial + entradas em dinheiro − saídas em dinheiro; by_method informativo; movements. session null = caixa fechado.",
				responses: { "200": { description: "{ session | null }" } },
			},
		},
		"/v1/finance/cash/open": {
			post: {
				tags: ["Finanças"],
				summary: "Abre o caixa",
				description:
					"Body: opening_cents (troco), notes?. No máximo 1 caixa aberto.",
				responses: {
					"201": { description: "{ session }" },
					"409": { description: "Já aberto" },
					"402": { description: "Paywall" },
				},
			},
		},
		"/v1/finance/cash/movements": {
			post: {
				tags: ["Finanças"],
				summary: "Suprimento (in) ou sangria (out)",
				description:
					"Body: direction in|out, amount_cents, notes?. Sangria não passa do esperado (422). Não conta como receita/despesa.",
				responses: {
					"201": { description: "{ session }" },
					"409": { description: "Sem caixa aberto" },
					"422": { description: "Dinheiro insuficiente" },
				},
			},
		},
		"/v1/finance/cash/close": {
			post: {
				tags: ["Finanças"],
				summary: "Fecha o caixa com o valor contado",
				description:
					"Body: counted_cents, notes?. Grava o esperado e a diferença (contado − esperado).",
				responses: {
					"200": { description: "{ session }" },
					"409": { description: "Sem caixa aberto" },
				},
			},
		},
		"/v1/finance/cash": {
			get: {
				tags: ["Finanças"],
				summary: "Histórico de caixas fechados",
				description: "Sem período: últimos 30.",
				parameters: [
					{ name: "from", in: "query", schema: { type: "string" } },
					{ name: "to", in: "query", schema: { type: "string" } },
				],
				responses: { "200": { description: "{ sessions[] }" } },
			},
		},
		"/v1/professional/metrics": {
			get: {
				tags: ["Professional"],
				summary:
					"Bundle executivo do negócio: receita (D1), em aberto, prevista, atendimentos (D10), ocupação, clientes e série diária",
				description:
					"from/to = datas locais do negócio (AAAA-MM-DD, até 366 dias). " +
					"realized/open/sold/ticket reutilizam as fórmulas D1/D10 do /finance/reports/summary " +
					"(validação cruzada). projected = agenda futura ativa na janela; " +
					"occupancy = atendimentos/expediente (working_hours − time_offs); " +
					"clients = ativos/novos/recorrentes na janela. GET puro (paywall isento).",
				parameters: [
					{
						name: "from",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
					{
						name: "to",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
				],
				responses: {
					"200": {
						description:
							"{ from, to, timezone, generated_at, revenue{realized_cents,open_cents,projected_cents}, services{done_count,sold_cents,avg_ticket_cents,avg_per_client_cents}, occupancy{available_minutes,occupied_minutes,blocked_minutes,occupancy_pct}, clients{active,new,returning,recurrence_pct}, series[{date,revenue_cents,sold_cents,done_count,occupied_minutes,available_minutes}] }",
					},
					"400": { description: "Período inválido" },
				},
			},
		},
		"/v1/crm/retention/at-risk": {
			get: {
				tags: ["CRM"],
				summary:
					"Clientes em risco por serviço (ciclo de retorno × dias sem visita), 1 linha por cliente",
				description:
					"Ciclo = mediana dos gaps de retornos por (cliente, serviço) no lookback " +
					"(≥3 pares; senão mediana do negócio). Em risco: days_since > cycle × threshold " +
					"E sem appointment futuro do par. Ordenado overdue_ratio DESC. " +
					"Telefone mascarado; marketing_consent decidido pelo profissional.",
				parameters: [
					{
						name: "threshold",
						in: "query",
						schema: {
							type: "number",
							default: 1.3,
							minimum: 1.0,
							maximum: 3.0,
						},
					},
					{
						name: "lookback_days",
						in: "query",
						schema: {
							type: "integer",
							default: 180,
							minimum: 30,
							maximum: 365,
						},
					},
					{
						name: "page",
						in: "query",
						schema: { type: "integer", default: 1, minimum: 1 },
					},
					{
						name: "page_size",
						in: "query",
						schema: { type: "integer", default: 20, minimum: 1, maximum: 100 },
					},
				],
				responses: {
					"200": {
						description:
							"{ meta{threshold,lookback_days,today}, summary{at_risk_clients,with_future_appointment_excluded}, services[{service_id,service_name,pairs_count,distinct_clients,median_cycle_days,cycle_source}], business_median_cycle_days, page, page_size, total, items[] }",
					},
					"400": {
						description: "Parâmetro fora da faixa / paginação inválida",
					},
				},
			},
		},
		"/v1/crm/retention/inactive": {
			get: {
				tags: ["CRM"],
				summary:
					"Clientes inativos (sem retorno há `days` dias e sem agenda futura)",
				description:
					"days_since do último atendimento concluído (histórico completo) > days " +
					"E nenhum appointment futuro. lifetime_sold_cents = Σ price_cents dos done. " +
					"Ordenado days_since DESC. Cliente soft-deleted nunca aparece.",
				parameters: [
					{
						name: "days",
						in: "query",
						schema: { type: "integer", default: 60, minimum: 30, maximum: 365 },
					},
					{
						name: "page",
						in: "query",
						schema: { type: "integer", default: 1, minimum: 1 },
					},
					{
						name: "page_size",
						in: "query",
						schema: { type: "integer", default: 20, minimum: 1, maximum: 100 },
					},
				],
				responses: {
					"200": {
						description:
							"{ meta{days,today}, summary{inactive_clients,with_future_appointment_excluded}, page, page_size, total, items[{client_id,name,phone_e164,marketing_consent,last_visit_date,days_since,last_service_name,total_done_visits,lifetime_sold_cents,next_appointment_at}] }",
					},
					"400": {
						description: "Parâmetro fora da faixa / paginação inválida",
					},
				},
			},
		},
		"/v1/finance/reports/summary": {
			get: {
				tags: ["Finanças"],
				summary:
					"Resumo do período: faturamento, despesas, resultado, ticket médio",
				description:
					"from/to = datas locais do negócio (AAAA-MM-DD, até 366 dias). Faturamento = " +
					"recebimentos (regime de caixa); despesas pagas; by_method; series diária; " +
					"done_count/sold_cents/avg_ticket_cents/avg_per_client_cents sobre atendimentos " +
					"concluídos; open_cents = em aberto agora.",
				parameters: [
					{
						name: "from",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
					{
						name: "to",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
				],
				responses: {
					"200": { description: "Resumo" },
					"400": { description: "Período inválido" },
				},
			},
		},
		"/v1/finance/reports/services": {
			get: {
				tags: ["Finanças"],
				summary: "Atendimentos concluídos por serviço (quantidade e valor)",
				description: "Kit conta como o kit. Ordenado pelo total.",
				parameters: [
					{
						name: "from",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
					{
						name: "to",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
				],
				responses: {
					"200": { description: "{ items[] }" },
					"400": { description: "Período inválido" },
				},
			},
		},
		"/v1/finance/goals/{month}": {
			get: {
				tags: ["Finanças"],
				summary: "Meta do mês com realizado e % atingido",
				parameters: [
					{
						name: "month",
						in: "path",
						required: true,
						schema: { type: "string", example: "2026-11" },
					},
				],
				responses: {
					"200": {
						description:
							"target_cents (null = sem meta), achieved_cents, percent, remaining_cents, days_left, needed_per_day_cents",
					},
				},
			},
			put: {
				tags: ["Finanças"],
				summary: "Define/atualiza a meta do mês",
				description: "Body: target_cents (> 0).",
				parameters: [
					{
						name: "month",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: {
					"200": { description: "Meta" },
					"400": { description: "Inválido" },
					"402": { description: "Paywall" },
				},
			},
			delete: {
				tags: ["Finanças"],
				summary: "Remove a meta do mês",
				parameters: [
					{
						name: "month",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: { "200": { description: "Meta (target_cents null)" } },
			},
		},
		"/v1/finance/cashflow": {
			get: {
				tags: ["Finanças"],
				summary: "Fluxo de caixa projetado (próximos N dias)",
				description:
					"days 1–90 (padrão 30), em dias locais do negócio. Entradas = saldo dos " +
					"agendamentos pendentes/confirmados no dia; saídas = despesas a pagar no " +
					"vencimento; saldo acumulado a partir de 0. Atrasados em overdue_in_cents / " +
					"overdue_out_cents.",
				parameters: [
					{
						name: "days",
						in: "query",
						schema: { type: "integer", minimum: 1, maximum: 90 },
					},
				],
				responses: {
					"200": { description: "Projeção" },
					"400": { description: "Período inválido" },
				},
			},
		},
		"/v1/finance/transactions/{id}/receipt": {
			get: {
				tags: ["Finanças"],
				summary: "Dados do comprovante de um recebimento",
				description:
					"Atribui o número sequencial do negócio na 1ª emissão (depois é fixo). " +
					"Sem telefone/e-mail do cliente. Estornado → 409.",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": {
						description: "number, payment, business, client, appointment",
					},
					"404": { description: "Recebimento não encontrado" },
					"409": { description: "Estornado" },
				},
			},
		},
		"/v1/finance/online/account": {
			get: {
				tags: ["Finanças"],
				summary: "Recebimento online: disponível? situação da subconta Asaas",
				description:
					"status: none | pending | approved | rejected. Pendente consulta o Asaas.",
				responses: { "200": { description: "{ available, status }" } },
			},
			post: {
				tags: ["Finanças"],
				summary:
					"Ativa o recebimento online (cria a subconta Asaas do negócio)",
				description:
					"Body: cpf_cnpj, birth_date (CPF) ou company_type (CNPJ), mobile_phone, " +
					"income_cents, postal_code, address, address_number, complement?, province, " +
					"name?. A chave da subconta é guardada cifrada. Recurso desligado → 503.",
				responses: {
					"201": {
						description: "{ available, status: pending, mode: subaccount }",
					},
					"409": { description: "Já ativado" },
					"422": { description: "Recusado pelo Asaas" },
					"503": { description: "Indisponível" },
				},
			},
			delete: {
				tags: ["Finanças"],
				summary:
					"Desconecta a conta Asaas própria (remove webhook e apaga a chave)",
				description: "Só para conta conectada; conta criada pelo Agenva → 409.",
				responses: {
					"200": { description: "{ status: none }" },
					"409": { description: "Nada conectado ou conta criada pelo Agenva" },
				},
			},
		},
		"/v1/finance/online/connect": {
			post: {
				tags: ["Finanças"],
				summary:
					'Conecta a conta Asaas que o profissional já tem (chave de API "Agenva")',
				description:
					"Body: api_key. Valida a chave e a aprovação da conta, registra o webhook do " +
					"Agenva e cria chave Pix se não houver. A chave fica cifrada e nunca volta.",
				responses: {
					"201": {
						description: "{ available, status: approved, mode: connected }",
					},
					"409": { description: "Já ativado" },
					"422": { description: "Chave inválida ou conta não aprovada" },
					"503": { description: "Indisponível" },
				},
			},
		},
		"/v1/finance/charges": {
			get: {
				tags: ["Finanças"],
				summary: "Cobranças por link de um agendamento",
				parameters: [
					{
						name: "appointment_id",
						in: "query",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: { "200": { description: "{ charges[] }" } },
			},
			post: {
				tags: ["Finanças"],
				summary: "Gera cobrança por link (Pix, cartão ou boleto) na subconta",
				description:
					"Body: appointment_id, amount_cents? (padrão = saldo − cobranças em aberto), " +
					"due_date? (padrão = dia do atendimento). Exige subconta aprovada e CPF do cliente.",
				responses: {
					"201": { description: "{ charge } com invoice_url" },
					"409": { description: "Recebimento online não ativado/aprovado" },
					"422": {
						description: "Sem saldo, valor acima do saldo, cliente sem CPF",
					},
				},
			},
		},
		"/v1/finance/charges/{id}": {
			delete: {
				tags: ["Finanças"],
				summary: "Cancela cobrança em aberto (também no Asaas)",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: {
					"200": { description: "{ charge }" },
					"409": { description: "Não está em aberto" },
				},
			},
		},
		"/v1/working-hours": {
			get: {
				tags: ["WorkingHours"],
				summary: "Horário de funcionamento",
				responses: { "200": { description: "WorkingHours map" } },
			},
			put: {
				tags: ["WorkingHours"],
				summary: "Substitui horário de funcionamento",
				responses: {
					"200": { description: "Salvo" },
					"400": { description: "Janela inválida (fim <= início)" },
					"402": { description: "Paywall" },
				},
			},
		},
		"/p/{slug}": {
			get: {
				tags: ["PublicBooking"],
				summary: "Página pública de agendamento",
				security: [],
				parameters: [
					{
						name: "slug",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: { "200": { description: "HTML — wizard público" } },
			},
		},
		"/p/{slug}/info": {
			get: {
				tags: ["PublicBooking"],
				summary: "Dados públicos do prestador + serviços",
				security: [],
				parameters: [
					{
						name: "slug",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: {
					"200": { description: "Nome, segmento, serviços ativos" },
					"404": { description: "Slug inexistente" },
				},
			},
		},
		"/p/{slug}/busy": {
			get: {
				tags: ["PublicBooking"],
				summary: "Slots ocupados num período",
				security: [],
				parameters: [
					{
						name: "slug",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
					{
						name: "from",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
					{
						name: "to",
						in: "query",
						required: true,
						schema: { type: "string", format: "date" },
					},
				],
				responses: { "200": { description: "Intervalos ocupados" } },
			},
		},
		"/p/{slug}/book": {
			post: {
				tags: ["PublicBooking"],
				summary: "Cria agendamento público (status pending)",
				security: [],
				parameters: [
					{
						name: "slug",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: {
					"201": { description: "Agendamento criado (pending) + link .ics" },
					"400": { description: "Slot inválido/ocupado" },
					"404": { description: "Slug inexistente" },
					"429": { description: "Rate limit" },
				},
			},
		},
		"/p/{slug}/ics/{appointmentId}": {
			get: {
				tags: ["PublicBooking"],
				summary: "Arquivo .ics do agendamento (adicionar ao calendário)",
				security: [],
				parameters: [
					{
						name: "slug",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
					{
						name: "appointmentId",
						in: "path",
						required: true,
						schema: { type: "string", format: "uuid" },
					},
				],
				responses: { "200": { description: "text/calendar" } },
			},
		},
		"/v1/gcal/auth-url": {
			get: {
				tags: ["GCal"],
				summary: "URL de consentimento OAuth do Google Calendar",
				responses: {
					"200": { description: "{ url } — abrir no browser externo" },
					"401": { description: "Não autenticado" },
				},
			},
		},
		"/v1/gcal/callback": {
			get: {
				tags: ["GCal"],
				summary: "Callback OAuth (chamado pelo Google, não pelo dev)",
				security: [],
				description:
					"Troca code por refresh token e salva no business. state = firebaseUid.",
				responses: {
					"302": { description: "Redirect para a página de resultado" },
				},
			},
		},
		"/v1/gcal/status": {
			get: {
				tags: ["GCal"],
				summary: "Prestador conectado ao Google Calendar?",
				responses: { "200": { description: "{ connected: boolean }" } },
			},
		},
		"/v1/gcal": {
			delete: {
				tags: ["GCal"],
				summary: "Desconecta Google Calendar (apaga refresh token)",
				responses: { "200": { description: "Desconectado" } },
			},
		},
	},
} as const;
