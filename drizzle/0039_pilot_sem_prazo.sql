-- 0039: degustação de 7 dias. A partir daqui trial_ends_at VALE para 'pilot'.
-- O grupo piloto antigo (convertido na 0035) ainda carrega datas velhas do
-- trial extinto e seria bloqueado: limpa as datas, o acesso dele não vence.
-- RODAR ANTES de subir a API nova (contas novas já nascem com data).
UPDATE businesses SET trial_ends_at = NULL WHERE subscription_status = 'pilot';
