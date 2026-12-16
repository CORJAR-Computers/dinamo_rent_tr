-- 0030_web_sync_ack.sql — Cola de ACK pendientes (Fase B del plan Web <-> ERP)
--
-- WEB_SYNC_ACK_PENDIENTE: una fila por reserva web importada en Firebird cuyo
-- ACK (`POST /api/sync` con `desktopRef = RES-FB-<id>`) no llegó a la web.
-- Sin esta cola, si el primer envio fallaba y la reserva no volvia a aparecer
-- en ningun feed antes de reiniciar la app, la web se quedaba con
-- `synced = false` para siempre.
--
-- La cola se relee al inicio de cada ciclo del poller: lo confirmado se borra
-- (desaparece de la web como pendiente) y lo que vuelve a fallar incrementa
-- INTENTOS y guarda el motivo en ULTIMO_ERROR.
--
-- IDEMPOTENCIA: cada objeto se crea solo si no existe (guards contra RDB$,
-- patron del runner de migraciones). Sin SET TERM: el runner divide por ';'.

EXECUTE BLOCK
AS
BEGIN
  IF (NOT EXISTS(SELECT 1 FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = 'WEB_SYNC_ACK_PENDIENTE')) THEN
    EXECUTE STATEMENT '
      CREATE TABLE WEB_SYNC_ACK_PENDIENTE (
        ID_WEB       VARCHAR(64) NOT NULL,
        CODIGO       VARCHAR(32) NOT NULL,
        ID_RESERVA   INT NOT NULL,
        ID_CLIENTE   INT,
        INTENTOS     INT DEFAULT 0 NOT NULL,
        ULTIMO_ERROR VARCHAR(255),
        UPDATED_AT   TIMESTAMP,
        CONSTRAINT PK_WEB_SYNC_ACK_PENDIENTE PRIMARY KEY (ID_WEB)
      )';
END;

EXECUTE BLOCK
AS
BEGIN
  IF (NOT EXISTS(SELECT 1 FROM RDB$INDICES WHERE RDB$INDEX_NAME = 'IX_WEB_SYNC_ACK_PENDIENTE_ORDEN')) THEN
    EXECUTE STATEMENT 'CREATE INDEX IX_WEB_SYNC_ACK_PENDIENTE_ORDEN ON WEB_SYNC_ACK_PENDIENTE (UPDATED_AT)';
END;
