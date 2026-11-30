-- 0029_sync_web_pago.sql — Fase B del plan Web <-> ERP
--
-- WEB_RESERVA_PAGO: una fila por reserva de la pagina web. Guarda el token de
-- garantia de PlacetoPay (token, token_status, token_valid_until y
-- token_franchise) para poder cobrar en el mostrador con /api/payments/collect,
-- y el ID de la reserva local creada al importarla (idempotencia: si la fila
-- ya tiene ID_RESERVA, un evento repetido solo actualiza el pago).
--
-- TOKEN_VALID_UNTIL se guarda como texto ISO-8601 (lo que envia la web): evita
-- conversiones de zona horaria y el mostrador lo muestra o lo reenvia tal cual.
--
-- WEB_SYNC_CURSOR: fila unica (ID = 1) con la ultima revision aplicada del feed
-- /api/sync/events. El poller de 30 s reanuda desde aqui, no desde cero.
--
-- IDEMPOTENCIA: cada objeto se crea solo si no existe (guards contra RDB$,
-- patron del runner de migraciones). Sin SET TERM: el runner divide por ';'.

EXECUTE BLOCK
AS
BEGIN
  IF (NOT EXISTS(SELECT 1 FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = 'WEB_RESERVA_PAGO')) THEN
    EXECUTE STATEMENT '
      CREATE TABLE WEB_RESERVA_PAGO (
        ID_WEB            VARCHAR(64) NOT NULL,
        CODIGO            VARCHAR(32) NOT NULL,
        ID_RESERVA        INT,
        TOKEN             VARCHAR(255),
        TOKEN_STATUS      VARCHAR(20),
        TOKEN_VALID_UNTIL VARCHAR(30),
        TOKEN_FRANCHISE   VARCHAR(30),
        CARD_BRAND        VARCHAR(30),
        CARD_LAST4        VARCHAR(4),
        ESTADO_WEB        VARCHAR(20),
        UPDATED_AT        TIMESTAMP,
        CONSTRAINT PK_WEB_RESERVA_PAGO PRIMARY KEY (ID_WEB)
      )';
END;

EXECUTE BLOCK
AS
BEGIN
  IF (NOT EXISTS(SELECT 1 FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = 'WEB_SYNC_CURSOR')) THEN
    EXECUTE STATEMENT '
      CREATE TABLE WEB_SYNC_CURSOR (
        ID         INT NOT NULL,
        REVISION   BIGINT,
        UPDATED_AT TIMESTAMP,
        CONSTRAINT PK_WEB_SYNC_CURSOR PRIMARY KEY (ID)
      )';
END;

EXECUTE BLOCK
AS
BEGIN
  IF (NOT EXISTS(SELECT 1 FROM RDB$INDICES WHERE RDB$INDEX_NAME = 'IX_WEB_RESERVA_PAGO_RESERVA')) THEN
    EXECUTE STATEMENT 'CREATE INDEX IX_WEB_RESERVA_PAGO_RESERVA ON WEB_RESERVA_PAGO (ID_RESERVA)';
END;

EXECUTE BLOCK
AS
BEGIN
  IF (NOT EXISTS(SELECT 1 FROM RDB$INDICES WHERE RDB$INDEX_NAME = 'IX_WEB_RESERVA_PAGO_CODIGO')) THEN
    EXECUTE STATEMENT 'CREATE INDEX IX_WEB_RESERVA_PAGO_CODIGO ON WEB_RESERVA_PAGO (CODIGO)';
END;
