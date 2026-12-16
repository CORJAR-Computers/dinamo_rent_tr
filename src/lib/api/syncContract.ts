/**
 * syncContract.ts — Contrato de `POST /api/sync` visto desde el ERP.
 *
 * La fuente de verdad está en la web (`src/lib/server/syncContract.ts`); aquí se
 * usa la copia distribuible `contrato-sync.json`, que viaja con el código. No se
 * declara nada a mano: si la copia y la web se separan, `syncContract.test.ts`
 * lo detecta (comparándolas cuando el checkout de la web está al lado).
 *
 * Para actualizarla: copiar el JSON de `docs/contrato-sync.json` de la web sin
 * tocarlo. Cualquier ajuste "local" rompe el contraste y esconde la deriva.
 */
import contrato from './contrato-sync.json';

export const CONTRATO_SYNC = contrato;

export const ENTIDAD_RESERVATION = 'RESERVATION' as const;
export const ENTIDAD_CUSTOMER = 'CUSTOMER' as const;

/** Estados de la reserva web según el contrato (no los de Firebird). */
export const ESTADOS_RESERVA_WEB = CONTRATO_SYNC.estadosReserva;

/** Estados que el feed entrega al mostrador (`?since=`); `CANCELADA` incluida. */
export const ESTADOS_FEED_WEB = CONTRATO_SYNC.estadosFeed;

/** Estados que se importan como reserva nueva (`?pending=true`). */
export const ESTADOS_OPERATIVOS_WEB = CONTRATO_SYNC.estadosOperativos;
