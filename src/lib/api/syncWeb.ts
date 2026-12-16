// syncWeb.ts — Cliente de sincronización con la plataforma Web (Neon PostgreSQL)
//
// Fase A: feed incremental `GET /api/sync/events?since=<revisión>`.
// Fase B: el token de garantía viaja en `payment` y se persiste en Firebird
// (`WEB_RESERVA_PAGO`) junto al cursor local (`WEB_SYNC_CURSOR`), para que el
// poller reanude sin volver a importar nada.
import { invokeCmd } from './base';
import { ENTIDAD_RESERVATION } from './syncContract';
import { clienteApi } from './clientes';
import { rentaApi } from './rentas';
import { reservaApi } from './reservas';

export interface WebReservation {
	id: string;
	code: string;
	status: string;
	totalAmount: number;
	blockingAmount: number;
	days: number;
	pickupDate: string;
	returnDate: string;
	pickupTime: string;
	returnTime: string;
	pickupLocation: string;
	returnLocation: string;
	insurancePlan: string;
	synced: boolean;
	desktopRef: string | null;
	/** Revisión global del feed (la usa el cursor `since`). */
	syncRevision?: number;
	signatureDataUrl?: string | null;
	docPhotoUrl?: string | null;
	licensePhotoUrl?: string | null;
	customer: {
		id: string;
		docNumber: string;
		docType?: string;
		fullName: string;
		names?: string;
		lastnames?: string;
		email: string;
		phone: string;
		license?: string | null;
		hotel?: string | null;
		desktopId?: number | null;
	};
	vehicle: {
		id: string;
		name: string;
		plate: string | null;
		image: string;
	};
	payment?: {
		status: string;
		cardBrand?: string;
		cardLast4?: string;
		/** Token de garantía de PlacetoPay para cobrar en mostrador. */
		token?: string | null;
		tokenStatus?: string | null;
		tokenValidUntil?: string | null;
		tokenFranchise?: string | null;
	} | null;
}

/** Respuesta de `GET /api/sync/events`. */
export interface SyncEventosResp {
	ok: boolean;
	since: number;
	nextSince: number;
	hasMore: boolean;
	count: number;
	reservations: WebReservation[];
	error?: string;
}

export interface SyncWebResult {
	ok: boolean;
	totalPendientes: number;
	importadas: number;
	clientesNuevos: number;
	clientesReutilizados: number;
	errores: string[];
}

/** Resultado de un ciclo del feed (poller o botón «Sincronizar ahora»). */
export interface SyncCicloResult {
	ok: boolean;
	importadas: number;
	actualizadas: number;
	/** Reservas locales anuladas porque la web las canceló. */
	canceladas: number;
	/**
	 * Cancelaciones web que no se aplicaron porque el mostrador tiene una renta
	 * en curso: quedan marcadas para que alguien las revise a mano.
	 */
	requierenRevision: number;
	revisadas: number;
	cursor: number;
	errores: string[];
	/**
	 * Motivo por el que `GET /api/sync/events` falló y el ciclo cayó al flujo
	 * clásico de pendientes. Ausente = el feed funcionó.
	 */
	feedFallido?: string;
}

/** Token de pago persistido en Firebird (espejo de `repositories/sync_web.rs`). */
export interface PagoWeb {
	idWeb: string;
	codigo: string;
	idReserva: number | null;
	token: string | null;
	tokenStatus: string | null;
	tokenValidUntil: string | null;
	tokenFranchise: string | null;
	cardBrand: string | null;
	cardLast4: string | null;
	estadoWeb: string | null;
}

/**
 * Cancelación web que el mostrador no pudo aplicar (fila de `auditoria`).
 *
 * El espejo del pago solo guarda el estado final: la reserva sigue viva y el
 * motivo de no haberla anulado únicamente está aquí.
 */
export interface CancelacionWebNoAplicada {
	idReserva: number;
	codigo: string;
	motivo: string;
	fecha: string;
}

/**
 * ACK de importación que no llegó a la web (fila de `WEB_SYNC_ACK_PENDIENTE`).
 *
 * Se persiste para reintentarlo al inicio del ciclo siguiente aunque la reserva
 * no vuelva a aparecer en ningún feed ni se reinicie la app.
 */
export interface AckPendienteWeb {
	idWeb: string;
	codigo: string;
	idReserva: number;
	idCliente?: number | null;
	/** Lo cuenta el backend (solo lectura): no se envía al guardar. */
	intentos?: number;
	ultimoError?: string | null;
}

export const DEFAULT_WEB_SYNC_URL = 'https://www.dinamorentacar.co/api/sync';

let cachedIniConfig: { url: string; token: string } | null = null;

async function getSyncConfig(sessionId?: string): Promise<{ url: string; token: string }> {
	if (sessionId) {
		try {
			const cfg = await invokeCmd<{ url: string; token: string }>('sync_web_obtener_config', {
				sessionId
			});
			const url = (cfg.url || '').trim() || DEFAULT_WEB_SYNC_URL;
			const token = (cfg.token || '').trim();
			cachedIniConfig = { url, token };
		} catch {
			// Fuera de Tauri (Vitest/navegador) o sin comando disponible: seguir con respaldo local.
		}
	}

	const storedUrl =
		typeof window !== 'undefined' ? localStorage.getItem('dinamo.web.sync_url')?.trim() : '';
	const storedToken =
		typeof window !== 'undefined' ? localStorage.getItem('dinamo.web.sync_token')?.trim() : '';

	return {
		url: storedUrl || cachedIniConfig?.url || DEFAULT_WEB_SYNC_URL,
		token: storedToken || cachedIniConfig?.token || ''
	};
}

/**
 * Valor de `estadoWeb` cuando la web canceló pero la reserva local no se puede
 * anular porque tiene una renta en curso. Se guarda en `WEB_RESERVA_PAGO` como
 * cualquier otro estado, así que la señal queda persistida junto al vínculo.
 */
export const ESTADO_WEB_CANCELADA_CON_RENTA = 'CANCELADA_REVISAR';

/**
 * Valor que guardaban versiones anteriores: la columna `ESTADO_WEB` es
 * VARCHAR(20) y el texto largo se quedó en `CANCELADA_PENDIENTE`.
 */
const ESTADO_WEB_CANCELADA_LEGACY = 'CANCELADA_PENDIENTE';

/** ¿La web canceló la reserva pero sigue viva en el mostrador por una renta activa? */
export function esCanceladaPendienteRevision(estadoWeb?: string | null): boolean {
	return estadoWeb === ESTADO_WEB_CANCELADA_CON_RENTA || estadoWeb === ESTADO_WEB_CANCELADA_LEGACY;
}

/**
 * Una reserva web `PENDIENTE` todavía no está pagada: se espera al evento que la
 * deje en `CONFIRMADA` o `PAGADA`. Importarla antes la marcaría como pagada.
 */
function esReservaWebImportable(webR: WebReservation): boolean {
	return webR.status !== 'PENDIENTE';
}

/**
 * Deja en la bitácora el resultado de una cancelación web: aplicada (sin
 * `motivo`) o no aplicada, con el motivo por el que se dejó la reserva viva.
 *
 * El espejo del pago guarda el estado, no la razón: sin esta fila el caso solo
 * se puede adivinar. Un fallo al escribir no tumba el ciclo, se suma a `errores`.
 */
async function anotarCancelacionWeb(
	sessionId: string,
	idLocal: number,
	codigoWeb: string,
	motivo: string | undefined,
	errores: string[]
): Promise<void> {
	try {
		await syncWebApi.registrarCancelacionWeb(sessionId, idLocal, codigoWeb, motivo);
	} catch (err) {
		errores.push(
			motivo
				? `${codigoWeb}: la reserva ${idLocal} quedó sin anular (${motivo}) y no se pudo ` +
						`registrar en la bitácora (${(err as Error).message})`
				: `${codigoWeb}: se anuló la reserva ${idLocal} pero no se pudo registrar en la ` +
						`bitácora (${(err as Error).message})`
		);
	}
}

/**
 * ¿La reserva local tiene una renta en curso?
 *
 * Se consultan las rentas activas (`estado = Activa/Activo`) y se cruza por
 * `idReserva`. Si la consulta falla se lanza: sin poder comprobarlo es más
 * seguro no anular y dejar la reserva pendiente de revisión que cancelar una
 * reserva con un contrato abierto.
 */
async function tieneRentaActiva(sessionId: string, idReservaLocal: number): Promise<boolean> {
	const activas = await rentaApi.activas(sessionId);
	return activas.some((renta) => renta.idReserva === idReservaLocal);
}

/**
 * Deja en el espejo (`WEB_RESERVA_PAGO`) el estado que trae la web aunque la
 * anulación local falle. El espejo es la única constancia de que la web ya
 * canceló: cuando Firebird se niega (contrato completado), el evento no se
 * reintenta —el cursor ya avanzó— y el operador necesita verlo para resolverlo
 * a mano.
 */
async function guardarEspejoCancelada(sessionId: string, webR: WebReservation): Promise<void> {
	try {
		const pago = await syncWebApi.obtenerPago(sessionId, webR.id);
		await syncWebApi.guardarPago(sessionId, pagoDeReserva(webR, pago?.idReserva ?? null));
	} catch {
		// Es una ayuda de diagnóstico: no puede tumbar el ciclo.
	}
}

/** Proyecta el pago de la web al registro que se persiste en Firebird. */
function pagoDeReserva(webR: WebReservation, idReserva: number | null): PagoWeb {
	return {
		idWeb: webR.id,
		codigo: webR.code,
		idReserva,
		token: webR.payment?.token ?? null,
		tokenStatus: webR.payment?.tokenStatus ?? null,
		tokenValidUntil: webR.payment?.tokenValidUntil ?? null,
		tokenFranchise: webR.payment?.tokenFranchise ?? null,
		cardBrand: webR.payment?.cardBrand ?? null,
		cardLast4: webR.payment?.cardLast4 ?? null,
		estadoWeb: webR.status ?? null
	};
}

function soloFecha(valor: string): string {
	return valor.includes('T') ? valor.split('T')[0] : valor;
}

/** Parsea JSON de forma segura para evitar SyntaxError cuando un proxy/502 devuelve HTML. */
async function parseJsonSafe(res: Response): Promise<Record<string, unknown> | null> {
	const text = await res.text();
	if (!text) return null;
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/**
 * Tiempo máximo de una petición a la web (feed, pendientes y ACK).
 *
 * Sin plazo, un fetch que no responde deja el ciclo del poller en vuelo para
 * siempre: `enCurso` no se libera y el feed deja de sincronizarse en silencio.
 */
const TIMEOUT_PETICION_WEB_MS = 15_000;

/** `ms` solo lo usa el ACK, que recorta el plazo a lo que queda de presupuesto. */
function senalDePlazo(ms: number = TIMEOUT_PETICION_WEB_MS): AbortSignal {
	return AbortSignal.timeout(Math.max(1, Math.round(ms)));
}

/**
 * Presupuesto de ACK por ciclo de sincronización.
 *
 * El poller repite cada 15 min. Cada ACK fallido gasta hasta tres intentos con
 * sus esperas (250 + 500 ms, más el tiempo de red), así que un lote con varias
 * reservas sin confirmar alargaba el ciclo por encima del intervalo y el tick
 * siguiente llegaba con el anterior todavía en vuelo.
 *
 * Agotado el presupuesto, las reservas que faltan no esperan ni reintentan: se
 * dejan para la pasada siguiente (la web las sigue devolviendo en
 * `synced: false`, que es justo lo que hace la re-confirmación).
 */
const PRESUPUESTO_ACK_CICLO_MS = 8_000;

let presupuestoAck = PRESUPUESTO_ACK_CICLO_MS;

/**
 * Reservas web ya confirmadas en este ciclo. Evita repetir el POST cuando la
 * cola de pendientes y el feed entregan la misma reserva en la misma pasada.
 */
const acksConfirmadosCiclo = new Set<string>();

/** Estado de ACK por ciclo: presupuesto lleno y sin confirmaciones apuntadas. */
function reiniciarCicloAck(): void {
	presupuestoAck = PRESUPUESTO_ACK_CICLO_MS;
	acksConfirmadosCiclo.clear();
}

function idReservaDesdeDesktopRef(desktopRef?: string | null): number | null {
	if (!desktopRef) return null;
	const m = /^RES-FB-(\d+)$/i.exec(desktopRef.trim());
	if (!m) return null;
	const n = Number(m[1]);
	return Number.isInteger(n) && n > 0 ? n : null;
}

/** Marca de origen que `importarReserva` deja en las observaciones de la reserva local. */
const MARCA_ORIGEN_WEB = /\[ORIGEN: WEB - ([^\]]+)\]/i;

/**
 * Índice del ciclo: `código web → id de reserva local` según la marca de
 * origen, más el conjunto de ids que Firebird sigue devolviendo (las bajas
 * lógicas no aparecen en el listado). Vive un solo ciclo: la primera pasada
 * revisa cientos de históricos y un listado por evento sería inviable, pero
 * reutilizarlo entre ciclos lo dejaría sin las reservas creadas por el anterior.
 */
interface IndiceOrigenWeb {
	sessionId: string;
	porCodigo: Map<string, number>;
	vivos: Set<number>;
}

let indiceOrigenWeb: IndiceOrigenWeb | null = null;

async function indiceOrigenWebDe(sessionId: string): Promise<IndiceOrigenWeb> {
	if (indiceOrigenWeb?.sessionId === sessionId) return indiceOrigenWeb;

	const porCodigo = new Map<string, number>();
	const vivos = new Set<number>();
	for (const reserva of await reservaApi.listar(sessionId)) {
		vivos.add(reserva.id);
		const marca = MARCA_ORIGEN_WEB.exec(reserva.observaciones ?? '');
		if (marca) porCodigo.set(marca[1].trim().toUpperCase(), reserva.id);
	}
	indiceOrigenWeb = { sessionId, porCodigo, vivos };
	return indiceOrigenWeb;
}

/**
 * Id de reserva local solo si esa reserva sigue existiendo en Firebird.
 *
 * Un `WEB_RESERVA_PAGO.id_reserva` puede apuntar a una reserva eliminada: en
 * ese caso el vínculo ya no sirve y la reserva web debe volver a importarse en
 * lugar de darse por hecha para siempre.
 */
async function idReservaLocalVivo(sessionId: string, id: number | null): Promise<number | null> {
	if (id == null) return null;
	const indice = await indiceOrigenWebDe(sessionId);
	return indice.vivos.has(id) ? id : null;
}

/** Descarta el índice al empezar cada ciclo de sincronización. */
function olvidarIndiceOrigenWeb(): void {
	indiceOrigenWeb = null;
}

/**
 * Reserva local viva que corresponde a una reserva web.
 *
 * Se prueban en orden el vínculo guardado en el pago, el `desktopRef` moderno
 * (`RES-FB-<id>`, el ACK de Fase B) y, para el histórico que aún arrastra
 * `DESK-######`, la marca `[ORIGEN: WEB - <code>]` de las observaciones. Los
 * dos primeros se validan contra las reservas que Firebird sigue devolviendo:
 * un vínculo hacia una reserva eliminada ya no sirve.
 *
 * Sin el respaldo por marca, la primera pasada guardaba
 * `WEB_RESERVA_PAGO.id_reserva = NULL` y el primer evento posterior creaba una
 * reserva duplicada. Sin la validación de los vínculos, una reserva eliminada
 * en Firebird dejaba la reserva web saltada para siempre.
 */
async function idReservaLocalDeWeb(
	sessionId: string,
	webR: WebReservation,
	idDelPago: number | null = null
): Promise<number | null> {
	for (const id of [idDelPago, idReservaDesdeDesktopRef(webR.desktopRef)]) {
		const vivo = await idReservaLocalVivo(sessionId, id);
		if (vivo) return vivo;
	}
	// El índice solo recoge reservas vivas, así que la marca nunca apunta a una baja.
	const indice = await indiceOrigenWebDe(sessionId);
	return indice.porCodigo.get(webR.code.trim().toUpperCase()) ?? null;
}

/**
 * ¿El vínculo guardado y el que la web tiene apuntan a reservas locales
 * distintas, ambas vivas?
 *
 * Es la única forma de que la importación reasigne una reserva web a otra local
 * sin que nadie lo note: el pago dice una cosa y el `desktopRef` que la web ya
 * aceptó dice otra (ACK tardío de otra terminal, reserva recreada a mano).
 * Cuando una de las dos ya no existe no hay conflicto: es una reparación, y el
 * vínculo se vuelve a resolver por `desktopRef` o por la marca de origen.
 */
async function conflictoDeVinculo(
	sessionId: string,
	webR: WebReservation,
	idDelPago: number | null
): Promise<{ idPayLink: number; mensaje: string } | null> {
	const idDeLaWeb = idReservaDesdeDesktopRef(webR.desktopRef);
	if (idDelPago == null || idDeLaWeb == null || idDelPago === idDeLaWeb) return null;

	const pagoVivo = await idReservaLocalVivo(sessionId, idDelPago);
	const webVivo = await idReservaLocalVivo(sessionId, idDeLaWeb);
	if (!pagoVivo || !webVivo) return null;

	return {
		idPayLink: pagoVivo,
		mensaje: `vínculo en conflicto: el mostrador tiene la reserva ${pagoVivo} y la web ya la vinculó a RES-FB-${webVivo}`
	};
}

/** Intentos del ACK a la web: el envío y dos reintentos con espera creciente. */
const ACK_INTENTOS = 3;
const ACK_ESPERA_MS = 250;

function esperar(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Un 4xx no mejora reintentando (credencial rechazada, ruta inexistente) salvo 429. */
function esErrorDefinitivo(status: number): boolean {
	return status >= 400 && status < 500 && status !== 429;
}

/**
 * Resultado de confirmar un ACK en la web.
 *
 * `conflicto` marca lo que no mejora reintentando: el 409 (la web ya tiene ese
 * vínculo fijado a otro valor —`desktopRef`, cliente del mostrador o la
 * devolución real, que es inmutable—) y el 400 de devolución. La web compara
 * contra lo guardado, así que el ACK no entra en la cola de pendientes: solo se
 * avisa al operador, que es quien puede resolverlo.
 *
 * `codigo` es el `codigo` del contrato cuando la web lo manda
 * (`DEVOLUCION_INVALIDA`, `DEVOLUCION_EN_FUTURO`, `DEVOLUCION_INMUTABLE`). Sin
 * él, un rechazo de la devolución se veía como un 400 o un 409 genérico.
 */
type AckResultado =
	| { ok: true }
	| {
			ok: false;
			mensaje: string;
			conflicto: boolean;
			codigo?: string;
			/** No se llegó a intentar el envío por presupuesto: no cuenta como intento. */
			aplazado?: boolean;
	  };

/**
 * Motivo y `codigo` del rechazo, tal como los explica la web.
 *
 * El 409 trae una frase con el vínculo vigente y el que llegó; perderla dejaba
 * «HTTP 409», que no dice nada al operador. Los errores de la devolución añaden
 * `codigo` (`DEVOLUCION_INVALIDA`, `DEVOLUCION_EN_FUTURO`, `DEVOLUCION_INMUTABLE`),
 * que es lo único que distingue un rechazo definitivo de uno reintentable.
 */
async function motivoDelRechazo(res: Response): Promise<{ mensaje: string; codigo?: string }> {
	try {
		const crudo =
			typeof (res as { json?: unknown }).json === 'function'
				? await res.json()
				: JSON.parse(await res.text());
		const cuerpo = crudo as { error?: unknown; codigo?: unknown } | null;
		const error = cuerpo?.error;
		const codigo = cuerpo?.codigo;
		return {
			mensaje: typeof error === 'string' && error.trim() ? error.trim() : `HTTP ${res.status}`,
			...(typeof codigo === 'string' && codigo.trim() ? { codigo: codigo.trim() } : {})
		};
	} catch {
		// La web puede contestar 409 sin cuerpo JSON: queda el código.
		return { mensaje: `HTTP ${res.status}` };
	}
}

/**
 * Confirma a la web que la reserva ya vive en Firebird (`desktopRef RES-FB-<id>`).
 *
 * Ese POST es lo que pone `synced: true` en la web. Antes se enviaba una sola vez
 * y sin mirar `res.ok`: si la respuesta era un 500 o la petición se perdía, la
 * reserva se quedaba en `synced: false` y el ERP no volvía a intentarlo (la
 * importación es idempotente, así que la siguiente pasada salía por la rama de
 * «ya importada» sin ACK).
 *
 * Devuelve `null` si la web confirmó y el motivo del fallo si no.
 */
/**
 * Cuerpo del ACK de una reserva, tal como lo declara `CONTRATO_SYNC.peticion`
 * (`contrato-sync.json`, copiado de la web). Se exporta para que el test pueda
 * contrastar los campos con el contrato sin hablar con la web.
 */
export function cuerpoDelAck(
	reserva: { id: string },
	idReserva: number,
	idCliente?: number,
	returnedAt?: string | null
): Record<string, unknown> {
	return {
		entity: ENTIDAD_RESERVATION,
		entityId: reserva.id,
		desktopRef: `RES-FB-${idReserva}`,
		...(idCliente ? { desktopCustomerId: idCliente } : {}),
		// Solo viaja al confirmar la devolución: la web lo guarda como definitivo
		// (un segundo valor distinto responde 409 `DEVOLUCION_INMUTABLE`).
		...(returnedAt ? { returnedAt } : {})
	};
}

/**
 * Instante de la devolución real en ISO-8601, o `null` si falta la fecha.
 *
 * La hora del cierre viene del mostrador (hora local), así que se compone con
 * `Date` y se envía en UTC (`…Z`), que es el formato con offset que valida la
 * web. Sin hora se usa `00:00`.
 */
export function instanteDevolucion(fecha?: string | null, hora?: string | null): string | null {
	const dia = (fecha ?? '').slice(0, 10);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return null;
	const hhmm = (hora ?? '00:00').slice(0, 5);
	const instante = new Date(`${dia}T${hhmm}:00`);
	return Number.isNaN(instante.getTime()) ? null : instante.toISOString();
}

async function confirmarImportacionWeb(
	sessionId: string,
	reserva: { id: string; code: string },
	idReserva: number,
	idCliente?: number,
	returnedAt?: string | null
): Promise<AckResultado> {
	const fallo = (
		mensaje: string,
		conflicto = false,
		codigo?: string,
		aplazado = false
	): AckResultado => ({
		ok: false,
		mensaje,
		conflicto,
		...(codigo ? { codigo } : {}),
		...(aplazado ? { aplazado } : {})
	});

	let config: { url: string; token: string };
	try {
		config = await getSyncConfig(sessionId);
	} catch (e) {
		return fallo(`No se pudo leer [web_sync]: ${(e as Error).message}`);
	}
	if (!config.token) return fallo('Falta [web_sync].token en config.ini');

	const cuerpo = JSON.stringify(cuerpoDelAck(reserva, idReserva, idCliente, returnedAt));

	let ultimoError = 'sin detalle';
	let intentosHechos = 0;
	for (let intento = 1; intento <= ACK_INTENTOS; intento++) {
		// Sin presupuesto no se envía nada: el ciclo termina a tiempo y la reserva
		// se confirma en la pasada siguiente.
		if (presupuestoAck <= 0) {
			ultimoError = 'presupuesto de ACK del ciclo agotado';
			// Si no se llegó a enviar ni un intento, no es un fallo de la web: se
			// aplaza sin encolar ni gastar intento en la cola de pendientes.
			if (intentosHechos === 0) return fallo(ultimoError, false, undefined, true);
			break;
		}
		intentosHechos++;
		const inicio = Date.now();
		try {
			const res = await fetch(config.url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-sync-token': config.token
				},
				body: cuerpo,
				// El plazo nunca supera lo que queda de presupuesto del ciclo.
				signal: senalDePlazo(presupuestoAck)
			});
			if (res.ok) {
				acksConfirmadosCiclo.add(reserva.id);
				return { ok: true };
			}
			if (res.status === 409) {
				// La web rechaza reasignar un vínculo que ya tiene fijado (o una
				// devolución que ya tenía otro instante): reintentarlo da exactamente
				// el mismo 409, así que se corta aquí y se devuelve el motivo y el
				// `codigo` para que el aviso llegue al operador con el vínculo vigente.
				const rechazo = await motivoDelRechazo(res);
				console.warn(
					`La web rechazó el ACK de la reserva ${reserva.code}` +
						(rechazo.codigo ? ` (${rechazo.codigo})` : '') +
						`: ${rechazo.mensaje} ` +
						(rechazo.codigo?.startsWith('DEVOLUCION_')
							? 'No se reintenta: la devolución real de la web ya está fijada.'
							: 'No se reintenta: el vínculo solo se puede resolver a mano.')
				);
				return fallo(rechazo.mensaje, true, rechazo.codigo);
			}
			if (esErrorDefinitivo(res.status)) {
				// Un 400 de la devolución lleva `codigo` y tampoco mejora reintentando:
				// la fecha inválida o futura seguiría siéndolo en el intento siguiente.
				const rechazo = await motivoDelRechazo(res);
				if (rechazo.codigo?.startsWith('DEVOLUCION_')) {
					console.warn(
						`La web rechazó la devolución de la reserva ${reserva.code} ` +
							`(${rechazo.codigo}): ${rechazo.mensaje}`
					);
					return fallo(rechazo.mensaje, true, rechazo.codigo);
				}
			}
			ultimoError = `HTTP ${res.status}`;
			if (esErrorDefinitivo(res.status)) break;
		} catch (e) {
			ultimoError = (e as Error).message;
		} finally {
			presupuestoAck -= Date.now() - inicio;
		}
		if (intento < ACK_INTENTOS) {
			// La espera también se recorta para no pasarse del presupuesto.
			const pausa = Math.min(ACK_ESPERA_MS * intento, Math.max(0, presupuestoAck));
			if (pausa > 0) {
				await esperar(pausa);
				presupuestoAck -= pausa;
			}
		}
	}

	console.warn(
		`No se pudo confirmar la reserva web ${reserva.code} a la web (${ultimoError}); ` +
			'se reintentará en el próximo evento o pasada de pendientes.'
	);
	return fallo(ultimoError);
}

/**
 * Qué pasó al confirmar a la web la devolución real de una reserva importada.
 *
 * `no-aplica` es lo normal en una reserva que nació en el mostrador: no hay
 * fila en `WEB_RESERVA_PAGO` y la web no tiene nada que confirmar.
 */
export type ResultadoDevolucionWeb =
	| { estado: 'confirmada' }
	| { estado: 'no-aplica' }
	| { estado: 'rechazada'; mensaje: string; codigo?: string };

/**
 * Confirma a la web la devolución real de una reserva (campo `returnedAt`).
 *
 * Se llama al cerrar la renta en el mostrador, que es cuando existe la
 * devolución real. La web guarda ese instante como definitivo: un segundo envío
 * con otro valor responde 409 `DEVOLUCION_INMUTABLE` y no se reintenta, porque
 * repetirlo daría lo mismo. Un `returnedAt` anterior a la entrega o futuro
 * responde 400 `DEVOLUCION_INVALIDA` / `DEVOLUCION_EN_FUTURO`, también sin
 * reintento: el dato hay que corregirlo en el mostrador.
 *
 * No lanza: el cierre de la renta ya está hecho en Firebird y un fallo de red
 * no puede tumbarlo. Devuelve el motivo y el `codigo` para que el operador lo vea.
 */
export async function confirmarDevolucionWeb(
	sessionId: string,
	idReserva: number,
	returnedAt: string
): Promise<ResultadoDevolucionWeb> {
	let pago: PagoWeb | null;
	try {
		// Búsqueda directa por la reserva local: el listado tiene tope de 1000 filas
		// y un vínculo antiguo quedaría fuera.
		pago = await syncWebApi.obtenerPagoPorReserva(sessionId, idReserva);
	} catch (e) {
		return {
			estado: 'rechazada',
			mensaje: `No se pudo leer WEB_RESERVA_PAGO: ${(e as Error).message}`
		};
	}
	if (!pago || pago.idReserva !== idReserva) return { estado: 'no-aplica' };

	// El envío lo dispara el operador, no el poller: se le da presupuesto propio
	// aunque el ciclo anterior lo haya agotado.
	presupuestoAck = Math.max(presupuestoAck, PRESUPUESTO_ACK_CICLO_MS);

	const res = await confirmarImportacionWeb(
		sessionId,
		{ id: pago.idWeb, code: pago.codigo },
		idReserva,
		undefined,
		returnedAt
	);
	return res.ok
		? { estado: 'confirmada' }
		: {
				estado: 'rechazada',
				mensaje: res.mensaje,
				...(res.codigo ? { codigo: res.codigo } : {})
			};
}

/**
 * Anota en el ciclo un ACK que no llegó. La reserva SÍ está importada: no se
 * cuenta como error de importación, pero el operador debe poder verlo y la
 * siguiente pasada de pendientes o evento la confirmará.
 */
function anotarAckFallido(
	errores: string[],
	webR: WebReservation,
	res: { ack: boolean; ackError?: string; ackConflicto?: boolean }
): void {
	if (res.ack) return;
	// Un 409 no se reintenta: decir «se reintentará» prometería algo que no pasa.
	errores.push(
		res.ackConflicto
			? `${webR.code}: importada en Firebird, pero la web rechazó el ACK ` +
					`(${res.ackError ?? 'sin detalle'}); no se reintentará y hay que ` +
					'revisar el vínculo a mano'
			: `${webR.code}: importada en Firebird, pero la web no confirmó el ACK ` +
					`(${res.ackError ?? 'sin detalle'}); se reintentará`
	);
}

/** Tope de ACK pendientes reintentados por ciclo: el resto espera al siguiente. */
const ACK_PENDIENTES_POR_CICLO = 10;

/**
 * Anota en Firebird un ACK que no llegó a la web.
 *
 * Sin esta fila, si el primer envío fallaba y la reserva no volvía a aparecer
 * en ningún feed, la web se quedaba en `synced: false` para siempre.
 */
async function encolarAckFallido(
	sessionId: string,
	ack: Omit<AckPendienteWeb, 'intentos' | 'ultimoError'>,
	error: string
): Promise<void> {
	try {
		// Sin `intentos`: lo incrementa el backend, así reencolar no reinicia el
		// contador que limita los reintentos.
		await syncWebApi.guardarAckPendiente(sessionId, { ...ack, ultimoError: error });
	} catch (e) {
		console.warn(`No se pudo guardar el ACK pendiente de ${ack.codigo}:`, e);
	}
}

/**
 * Reintenta la cola de ACK pendientes al inicio del ciclo.
 *
 * Consume el mismo presupuesto que el resto del ciclo; lo que vuelve a fallar
 * se queda en la cola con `intentos` incrementado para la pasada siguiente.
 */
async function reintentarAcksPendientes(sessionId: string, errores: string[]): Promise<void> {
	let pendientes: AckPendienteWeb[];
	try {
		pendientes = await syncWebApi.listarAcksPendientes(sessionId);
	} catch (e) {
		errores.push(`No se pudo leer la cola de ACK pendientes: ${(e as Error).message}`);
		return;
	}

	let fallidos = 0;
	let aplazados = 0;
	for (const ack of pendientes.slice(0, ACK_PENDIENTES_POR_CICLO)) {
		const res = await confirmarImportacionWeb(
			sessionId,
			{ id: ack.idWeb, code: ack.codigo },
			ack.idReserva,
			ack.idCliente ?? undefined
		);
		// Presupuesto agotado sin intentar el envío: la fila se queda tal cual, con
		// el mismo contador de intentos, para el ciclo siguiente.
		if (!res.ok && res.aplazado) {
			aplazados++;
			continue;
		}
		try {
			if (res.ok) {
				await syncWebApi.borrarAckPendiente(sessionId, ack.idWeb);
			} else if (res.conflicto) {
				// La web ya tiene el vínculo fijado a otro valor: cada ciclo volvería a
				// recibir el mismo 409. Sale de la cola y el aviso queda visible.
				await syncWebApi.borrarAckPendiente(sessionId, ack.idWeb);
				errores.push(`${ack.codigo}: la web rechazó el ACK (${res.mensaje}); no se reintentará`);
			} else {
				fallidos++;
				await syncWebApi.guardarAckPendiente(sessionId, {
					idWeb: ack.idWeb,
					codigo: ack.codigo,
					idReserva: ack.idReserva,
					idCliente: ack.idCliente,
					ultimoError: res.mensaje
				});
			}
		} catch (e) {
			errores.push(
				`No se pudo actualizar la cola de ACK de ${ack.codigo}: ${(e as Error).message}`
			);
		}
	}

	if (fallidos > 0) {
		errores.push(
			`${fallidos} ACK pendientes siguen sin confirmarse en la web; se reintentarán en el próximo ciclo.`
		);
	}
	if (aplazados > 0) {
		errores.push(
			`${aplazados} ACK pendientes quedan para el próximo ciclo (presupuesto de ACK agotado); no se gastó intento.`
		);
	}
}

export const syncWebApi = {
	/**
	 * Consulta cuántas reservas web están pendientes de importar en mostrador
	 */
	consultarPendientes: async (
		customUrl?: string,
		customToken?: string,
		sessionId?: string
	): Promise<{ ok: boolean; count: number; reservations: WebReservation[] }> => {
		try {
			const config = await getSyncConfig(sessionId);
			const syncUrl = customUrl || config.url;
			const syncToken = customToken || config.token;
			if (!syncToken) {
				return { ok: false, count: 0, reservations: [] };
			}

			const res = await fetch(`${syncUrl}?pending=true`, {
				headers: {
					'x-sync-token': syncToken
				},
				signal: senalDePlazo()
			});
			const data = await parseJsonSafe(res);
			if (res.ok && data?.ok) {
				const todas = (data.reservations as WebReservation[]) || [];
				// Una reserva PENDIENTE aún no está pagada: no es una reserva por importar.
				const reservations = todas.filter(esReservaWebImportable);
				return { ok: true, count: reservations.length, reservations };
			}
			return { ok: false, count: 0, reservations: [] };
		} catch {
			return { ok: false, count: 0, reservations: [] };
		}
	},

	/**
	 * Feed incremental de la web (`/api/sync/events`).
	 * No lanza: devuelve `ok: false` si el endpoint aún no está desplegado o
	 * rechaza la credencial (el llamador cae al flujo clásico de pendientes).
	 */
	consultarEventos: async (
		since: number,
		limit = 100,
		customUrl?: string,
		customToken?: string
	): Promise<SyncEventosResp> => {
		const vacio: SyncEventosResp = {
			ok: false,
			since,
			nextSince: since,
			hasMore: false,
			count: 0,
			reservations: []
		};
		try {
			const config = await getSyncConfig();
			const syncUrl = customUrl || config.url;
			const syncToken = customToken || config.token;
			if (!syncToken) {
				return { ...vacio, error: 'Falta configurar [web_sync].token en config.ini' };
			}

			const res = await fetch(`${syncUrl}/events?since=${since}&limit=${limit}`, {
				headers: { 'x-sync-token': syncToken },
				signal: senalDePlazo()
			});
			const data = await parseJsonSafe(res);
			if (!res.ok || !data?.ok) {
				return {
					...vacio,
					error: (data?.error as string | undefined) || `HTTP ${res.status}`
				};
			}
			return {
				ok: true,
				since: Number(data.since ?? since),
				nextSince: Number(data.nextSince ?? since),
				hasMore: Boolean(data.hasMore),
				count: Number(data.count ?? 0),
				reservations: (data.reservations ?? []) as WebReservation[]
			};
		} catch (e) {
			return { ...vacio, error: (e as Error).message };
		}
	},

	/** Cursor local del feed (null = primera sincronización). */
	leerCursor: (sessionId: string) =>
		invokeCmd<number | null>('sync_web_leer_cursor', { sessionId }),

	/** Persiste el cursor tras aplicar un lote de eventos. */
	guardarCursor: (sessionId: string, revision: number) =>
		invokeCmd<number>('sync_web_guardar_cursor', { sessionId, revision }),

	/** Pago ya importado de esa reserva web (null = nunca se importó). */
	obtenerPago: (sessionId: string, idWeb: string) =>
		invokeCmd<PagoWeb | null>('sync_web_obtener_pago', { sessionId, idWeb }),

	/** Pago vinculado a una reserva local (búsqueda directa, sin el tope de 1000 del listado). */
	obtenerPagoPorReserva: (sessionId: string, idReserva: number) =>
		invokeCmd<PagoWeb | null>('sync_web_obtener_pago_por_reserva', { sessionId, idReserva }),

	/** Guarda el token de garantía de una reserva web. */
	guardarPago: (sessionId: string, pago: PagoWeb) =>
		invokeCmd<PagoWeb>('sync_web_guardar_pago', { sessionId, pago }),

	/** ACK pendientes de confirmar (persistidos en Firebird). */
	listarAcksPendientes: (sessionId: string) =>
		invokeCmd<AckPendienteWeb[]>('sync_web_listar_acks_pendientes', { sessionId }),

	/** Anota (upsert) un ACK pendiente. */
	guardarAckPendiente: (sessionId: string, ack: AckPendienteWeb) =>
		invokeCmd<AckPendienteWeb>('sync_web_guardar_ack_pendiente', { sessionId, ack }),

	/**
	 * Deja en la bitácora (`auditoria`) el resultado de una cancelación web.
	 * Sin `motivo` la anulación se aplicó; con `motivo`, la reserva quedó como
	 * estaba (renta activa, rechazo del mostrador) y esa decisión también debe
	 * poder reconstruirse: el espejo solo guarda el estado final.
	 */
	registrarCancelacionWeb: (
		sessionId: string,
		idReserva: number,
		codigo: string,
		motivo?: string
	) =>
		invokeCmd<void>('sync_web_registrar_cancelacion', {
			sessionId,
			idReserva,
			codigo,
			motivo
		}),

	/**
	 * Vínculos web con su token de garantía, del más reciente al más antiguo.
	 * La tabla de reservas lo usa para decir si la garantía es cobrable.
	 */
	listarPagos: (sessionId: string) => invokeCmd<PagoWeb[]>('sync_web_listar_pagos', { sessionId }),

	/** Cancelaciones web que no se pudieron aplicar (de la bitácora). */
	cancelacionesNoAplicadas: (sessionId: string, limite?: number) =>
		invokeCmd<CancelacionWebNoAplicada[]>('sync_web_cancelaciones_no_aplicadas', {
			sessionId,
			limite
		}),

	/** Quita de la cola un ACK ya confirmado por la web. */
	borrarAckPendiente: (sessionId: string, idWeb: string) =>
		invokeCmd<void>('sync_web_borrar_ack_pendiente', { sessionId, idWeb }),

	/**
	 * Descarga e importa reservas web garantizando CERO DUPLICADOS de clientes
	 * en Firebird. Idempotente también frente a la reserva local: si el vínculo
	 * guardado en el pago sigue siendo válido, solo refresca el token.
	 */
	importarReserva: async (
		sessionId: string,
		webR: WebReservation
	): Promise<{
		importada: boolean;
		idReserva: number;
		ack: boolean;
		ackError?: string;
		/** La web rechazó el ACK (409): reintentarlo no lo arregla. */
		ackConflicto?: boolean;
		/** Presupuesto de ACK agotado sin intentar el envío: no se encoló. */
		ackAplazado?: boolean;
		/** Vínculo ambiguo: no se importó ni se reasignó nada. */
		conflicto?: string;
	}> => {
		const pagoExistente = await syncWebApi.obtenerPago(sessionId, webR.id);
		// Antes de resolver: si el vínculo local y el que la web ya aceptó están
		// vivos y discrepan, se corta aquí. Nada de importar ni de reescribir el
		// pago con otro id.
		const conflicto = await conflictoDeVinculo(sessionId, webR, pagoExistente?.idReserva ?? null);
		if (conflicto) {
			return {
				importada: false,
				idReserva: conflicto.idPayLink,
				ack: false,
				conflicto: conflicto.mensaje
			};
		}
		// `idReserva` nulo (fila escrita por la primera pasada antigua), apuntando a
		// una reserva ya eliminada en Firebird, o pago ausente con reserva local ya
		// creada: se resuelve por `desktopRef` y marca de origen para no duplicarla.
		const idYaImportada = await idReservaLocalDeWeb(
			sessionId,
			webR,
			pagoExistente?.idReserva ?? null
		);
		if (idYaImportada) {
			await syncWebApi.guardarPago(sessionId, pagoDeReserva(webR, idYaImportada));
			// La web solo trae `synced: false` cuando aún no recibió el ACK (pasada
			// de pendientes y eventos que cambian la reserva). Volver a confirmarlo
			// aquí es la vía de recuperación si el primer envío se perdió: el POST
			// es idempotente en la web (fija `synced`, `syncedAt` y `desktopRef`).
			const ack: AckResultado =
				webR.synced || acksConfirmadosCiclo.has(webR.id)
					? { ok: true }
					: await confirmarImportacionWeb(sessionId, webR, idYaImportada);
			if (!ack.ok && !ack.conflicto && !ack.aplazado) {
				// Solo lo que puede mejorar se encola: un 409 seguiría rechazándose y
				// un aplazado por presupuesto no debe gastar intentos.
				await encolarAckFallido(
					sessionId,
					{ idWeb: webR.id, codigo: webR.code, idReserva: idYaImportada },
					ack.mensaje
				);
			}
			return {
				importada: false,
				idReserva: idYaImportada,
				ack: ack.ok,
				...(ack.ok
					? {}
					: {
							ackError: ack.mensaje,
							ackConflicto: ack.conflicto,
							...(ack.aplazado ? { ackAplazado: true } : {})
						})
			};
		}

		// ── PASO 1: Deduplicación estricta de cliente en Firebird ──
		const cleanDoc = webR.customer.docNumber.trim();
		let idCliente: number;

		const busqueda = await clienteApi.listar(sessionId, cleanDoc);
		const clienteExistente = busqueda.find((c) => c.cliente.noDoc?.trim() === cleanDoc);

		if (clienteExistente) {
			idCliente = clienteExistente.cliente.id;
		} else {
			// Crear nuevo cliente con cifrado PII automático
			const nuevoCliente = await clienteApi.crear(sessionId, {
				tipoDoc: webR.customer.docType || 'CC',
				noDoc: cleanDoc,
				nombres: webR.customer.names || webR.customer.fullName,
				apellidos: webR.customer.lastnames || '',
				celular: webR.customer.phone,
				email: webR.customer.email,
				hotel: webR.customer.hotel || undefined,
				noLicencia: webR.customer.license || undefined,
				estado: 'Activo'
			});
			idCliente = nuevoCliente.cliente.id;
		}

		// ── PASO 2: Inserción de la reserva en Firebird ──
		const fechaRec = soloFecha(webR.pickupDate);
		const fechaRet = soloFecha(webR.returnDate);

		const tieneDoc = webR.docPhotoUrl ? 'SÍ (Digitalizado)' : 'NO';
		const tieneLic = webR.licensePhotoUrl ? 'SÍ (Digitalizada)' : 'NO';
		const tieneFirma = webR.signatureDataUrl ? 'SÍ (Firmado digitalmente)' : 'NO';

		const pagoAprobado = webR.payment?.status === 'APROBADO';
		const obs =
			`[ORIGEN: WEB - ${webR.code}]\n` +
			(pagoAprobado
				? `Pago: PAGADA ONLINE Place to Pay (${webR.payment?.cardBrand || 'Tarjeta'} •••• ${webR.payment?.cardLast4 || ''})\n`
				: `Pago: sin pago aprobado en la web (estado ${webR.status})\n`) +
			`Vehículo Solicitado: ${webR.vehicle.name}\n` +
			`Cobertura: ${webR.insurancePlan === 'TOTAL' ? 'Total Cero Deducible' : 'Básica Legal'}\n` +
			`Garantía a bloquear en mostrador: $${webR.blockingAmount.toLocaleString('es-CO')}\n` +
			`Documento: ${tieneDoc} | Licencia: ${tieneLic} | Firma: ${tieneFirma}`;

		const reservaCreada = await reservaApi.crear(sessionId, {
			idCliente,
			nombreCliente: webR.customer.fullName,
			fechaRecogida: fechaRec,
			horaRecogida: webR.pickupTime || '10:00',
			ubicacionRecogida: webR.pickupLocation,
			fechaRetorno: fechaRet,
			horaRetorno: webR.returnTime || '10:00',
			ubicacionRetorno: webR.returnLocation,
			categoriaVehiculo: webR.vehicle.name,
			placaAsignada: webR.vehicle.plate || undefined,
			diasCalculados: webR.days,
			horasExtras: 0,
			valorDia: String(Math.round(webR.totalAmount / (webR.days || 1))),
			valorHoraAdic: '0',
			costoLavado: '0',
			abono: pagoAprobado ? String(webR.totalAmount) : '0',
			total: String(webR.totalAmount),
			estado: 'Confirmada',
			observaciones: obs
		});

		// La reserva recién creada ya tiene marca de origen: se anota en el índice
		// del ciclo para que el evento no la cree otra vez si el pago no se guarda.
		if (indiceOrigenWeb?.sessionId === sessionId) {
			indiceOrigenWeb.porCodigo.set(webR.code.trim().toUpperCase(), reservaCreada.id);
			indiceOrigenWeb.vivos.add(reservaCreada.id);
		}

		// ── PASO 3: Persistir el token de garantía (Fase B) ──
		await syncWebApi.guardarPago(sessionId, pagoDeReserva(webR, reservaCreada.id));

		// ── PASO 4: Notificar a la Web la confirmación con IDs de mostrador ──
		// Un fallo aquí no revierte la importación (la reserva ya está en Firebird
		// y el token guardado): se devuelve en `ack` para que el ciclo lo registre.
		const ack = await confirmarImportacionWeb(sessionId, webR, reservaCreada.id, idCliente);
		if (!ack.ok && !ack.conflicto && !ack.aplazado) {
			await encolarAckFallido(
				sessionId,
				{
					idWeb: webR.id,
					codigo: webR.code,
					idReserva: reservaCreada.id,
					idCliente
				},
				ack.mensaje
			);
		}

		// Guardar en caché local los documentos digitales para consulta inmediata en mostrador
		if (
			typeof window !== 'undefined' &&
			(webR.docPhotoUrl || webR.licensePhotoUrl || webR.signatureDataUrl)
		) {
			try {
				localStorage.setItem(
					`dinamo.docs.${webR.code}`,
					JSON.stringify({
						code: webR.code,
						docPhotoUrl: webR.docPhotoUrl,
						licensePhotoUrl: webR.licensePhotoUrl,
						signatureDataUrl: webR.signatureDataUrl,
						customer: {
							fullName: webR.customer.fullName,
							docNumber: webR.customer.docNumber,
							docType: webR.customer.docType,
							license: webR.customer.license,
							phone: webR.customer.phone,
							email: webR.customer.email
						}
					})
				);
			} catch {
				// Ignorar cuota de localStorage excedida
			}
		}

		return {
			importada: true,
			idReserva: reservaCreada.id,
			ack: ack.ok,
			...(ack.ok
				? {}
				: {
						ackError: ack.mensaje,
						ackConflicto: ack.conflicto,
						...(ack.aplazado ? { ackAplazado: true } : {})
					})
		};
	},

	/**
	 * Importa las reservas que la web marca como pendientes (flujo clásico).
	 * Se conserva como respaldo: si `/api/sync/events` no está desplegado, el
	 * botón del mostrador sigue funcionando.
	 */
	sincronizarReservas: async (
		sessionId: string,
		customUrl?: string,
		customToken?: string
	): Promise<SyncWebResult> => {
		const resultado: SyncWebResult = {
			ok: true,
			totalPendientes: 0,
			importadas: 0,
			clientesNuevos: 0,
			clientesReutilizados: 0,
			errores: []
		};

		try {
			await getSyncConfig(sessionId);
			reiniciarCicloAck();
			olvidarIndiceOrigenWeb();
			const pendientesRes = await syncWebApi.consultarPendientes(customUrl, customToken);
			if (!pendientesRes.ok || pendientesRes.reservations.length === 0) {
				return resultado;
			}

			resultado.totalPendientes = pendientesRes.reservations.filter(esReservaWebImportable).length;

			for (const webR of pendientesRes.reservations) {
				// PENDIENTE aún no está pagada: no se importa hasta que la web la cobre.
				if (!esReservaWebImportable(webR)) continue;
				try {
					const res = await syncWebApi.importarReserva(sessionId, webR);
					if (res.conflicto) {
						resultado.ok = false;
						resultado.errores.push(`${webR.code}: ${res.conflicto}; no se importó ni se reasignó`);
						continue;
					}
					if (res.importada) resultado.importadas++;
					anotarAckFallido(resultado.errores, webR, res);
				} catch (err) {
					console.error(`Error importando reserva web ${webR.code}:`, err);
					resultado.errores.push(`${webR.code}: ${(err as Error).message}`);
				}
			}

			return resultado;
		} catch (e) {
			resultado.ok = false;
			resultado.errores.push((e as Error).message);
			return resultado;
		}
	},

	/**
	 * Aplica el feed incremental desde el cursor local: importa reservas
	 * nuevas, refresca el token de las ya importadas y avanza el cursor.
	 *
	 * El cursor SOLO avanza: un evento que falla se registra en `errores` y se
	 * salta, pero el cursor pasa de largo igualmente. Detenerlo hacía que el
	 * ciclo siguiente pidiera el mismo lote —y en la primera pasada, todo el
	 * histórico— en cada ciclo mientras el fallo persistiera.
	 */
	sincronizarEventos: async (sessionId: string): Promise<SyncCicloResult> => {
		const resultado: SyncCicloResult = {
			ok: true,
			importadas: 0,
			actualizadas: 0,
			canceladas: 0,
			requierenRevision: 0,
			revisadas: 0,
			cursor: 0,
			errores: []
		};

		let cursor: number | null;
		try {
			await getSyncConfig(sessionId);
			reiniciarCicloAck();
			cursor = await syncWebApi.leerCursor(sessionId);
		} catch (e) {
			resultado.ok = false;
			resultado.errores.push(`No se pudo leer el cursor local: ${(e as Error).message}`);
			return resultado;
		}
		// Sin cursor guardado = primera pasada tras actualizar el ERP: se importa
		// solo el atraso real (reservas que la web marca como NO sincronizadas) y
		// se fija la línea base en la última revisión, para no reimportar el
		// histórico que ya tiene su reserva local.
		const primeraPasada = cursor === null;
		resultado.cursor = cursor ?? 0;
		olvidarIndiceOrigenWeb();
		// Cola de ACK: lo que no se pudo confirmar en ciclos anteriores (o antes de
		// reiniciar la app) se reintenta antes de pedir el feed.
		await reintentarAcksPendientes(sessionId, resultado.errores);

		for (;;) {
			const eventos = await syncWebApi.consultarEventos(cursor ?? 0);
			if (!eventos.ok) {
				// Fase A aún no desplegada (404), credencial rechazada o error del
				// servidor: usar el flujo clásico para no dejar el botón inservible.
				// El motivo NO se descarta: sin él, una Fase A rota pasa inadvertida.
				const motivo = eventos.error || 'sin detalle del servidor';
				console.warn(
					`[Sync Web] /api/sync/events falló (${motivo}); se usa el flujo de pendientes.`
				);
				const clasica = await syncWebApi.sincronizarReservas(sessionId);
				return {
					ok: clasica.ok,
					importadas: clasica.importadas,
					actualizadas: 0,
					canceladas: 0,
					requierenRevision: 0,
					revisadas: clasica.totalPendientes,
					cursor: cursor ?? 0,
					errores: clasica.errores,
					feedFallido: motivo
				};
			}

			const desde = cursor ?? 0;

			for (const webR of eventos.reservations) {
				resultado.revisadas++;
				// El cursor avanza antes de procesar el evento: si falla queda saltado y
				// el lote no se repite en cada ciclo.
				if (typeof webR.syncRevision === 'number') {
					cursor = Math.max(cursor ?? 0, webR.syncRevision);
				}
				// Primera pasada: el histórico ya sincronizado no se reimporta como nueva
				// reserva local, pero sí respaldamos su token en WEB_RESERVA_PAGO si aún no existe.
				if (primeraPasada && webR.synced && webR.status !== 'CANCELADA') {
					if (webR.payment) {
						try {
							const pagoExistente = await syncWebApi.obtenerPago(sessionId, webR.id);
							// Se persiste con la reserva local resuelta y siempre que haya vínculo:
							// así se refrescan token y estado aunque el id no cambie. Un id nulo
							// dejaba la reserva «importada» sin vínculo y un id de una reserva
							// eliminada la dejaba saltada para siempre.
							const idVinculo = await idReservaLocalDeWeb(
								sessionId,
								webR,
								pagoExistente?.idReserva ?? null
							);
							if (idVinculo) {
								await syncWebApi.guardarPago(sessionId, pagoDeReserva(webR, idVinculo));
								resultado.actualizadas++;
							}
						} catch (err) {
							resultado.ok = false;
							resultado.errores.push(`${webR.code}: ${(err as Error).message}`);
						}
					}
					continue;
				}
				if (webR.status === 'CANCELADA') {
					// La web anuló la reserva: en vez de importarla, se anula la local.
					// No se envía ACK: no hay contrato en Firebird que confirmar y el
					// ACK fijaría `synced`/`desktopRef` de una reserva que no se importó.
					let idLocal: number | null = null;
					try {
						const pago = await syncWebApi.obtenerPago(sessionId, webR.id);
						idLocal = await idReservaLocalDeWeb(sessionId, webR, pago?.idReserva ?? null);
						// Nunca se importó: no hay nada que anular en el mostrador.
						if (!idLocal) continue;
						// Con una renta en curso la reserva no se toca: anularla dejaría al
						// cliente con el vehículo y el contrato apuntando a una reserva
						// cancelada. Queda marcada aparte para revisarla a mano.
						if (await tieneRentaActiva(sessionId, idLocal)) {
							resultado.requierenRevision++;
							resultado.errores.push(
								`${webR.code}: la web la canceló pero el mostrador tiene una renta ` +
									`activa (reserva ${idLocal}); no se anuló y queda pendiente de revisión`
							);
							await syncWebApi.guardarPago(sessionId, {
								...pagoDeReserva(webR, idLocal),
								estadoWeb: ESTADO_WEB_CANCELADA_CON_RENTA
							});
							await anotarCancelacionWeb(
								sessionId,
								idLocal,
								webR.code,
								'renta activa en el mostrador',
								resultado.errores
							);
							continue;
						}
						// `cancelar_reserva` es idempotente: si ya estaba cancelada devuelve
						// `cancelada: false` (no hay nada que hacer) y se niega a tocar una
						// completada, que cae en el `catch` con su motivo.
						const anulada = await reservaApi.cancelar(sessionId, idLocal);
						if (anulada.cancelada) {
							resultado.canceladas++;
							await anotarCancelacionWeb(
								sessionId,
								idLocal,
								webR.code,
								undefined,
								resultado.errores
							);
						}
						await syncWebApi.guardarPago(sessionId, pagoDeReserva(webR, idLocal));
					} catch (err) {
						resultado.ok = false;
						// El mensaje del puente puede venir como «Error: …»; en la bitácora
						// solo estorba.
						const detalle = (err as Error).message.replace(/^Error:\s*/, '');
						resultado.errores.push(`${webR.code}: no se pudo anular en el mostrador (${detalle})`);
						// El evento no se reintenta (el cursor avanza): además del espejo en
						// CANCELADA, la bitácora guarda por qué no se aplicó.
						if (idLocal) {
							await anotarCancelacionWeb(
								sessionId,
								idLocal,
								webR.code,
								`no se pudo anular en el mostrador: ${detalle}`,
								resultado.errores
							);
						}
						await guardarEspejoCancelada(sessionId, webR);
					}
					continue;
				}
				// PENDIENTE aún no está pagada: se espera al evento que la confirme o pague.
				if (!esReservaWebImportable(webR)) continue;
				try {
					const res = await syncWebApi.importarReserva(sessionId, webR);
					if (res.conflicto) {
						resultado.ok = false;
						resultado.errores.push(`${webR.code}: ${res.conflicto}; no se importó ni se reasignó`);
						continue;
					}
					if (res.importada) resultado.importadas++;
					else resultado.actualizadas++;
					anotarAckFallido(resultado.errores, webR, res);
				} catch (err) {
					resultado.ok = false;
					resultado.errores.push(`${webR.code}: ${(err as Error).message}`);
				}
			}

			// El cursor avanza aunque algún evento haya fallado: el fallo queda en
			// `errores` para corregirlo a mano, pero no se repite el lote en cada ciclo.
			cursor = Math.max(cursor ?? 0, eventos.nextSince);

			try {
				await syncWebApi.guardarCursor(sessionId, cursor ?? 0);
				resultado.cursor = cursor ?? 0;
			} catch (e) {
				resultado.ok = false;
				resultado.errores.push(`No se pudo guardar el cursor local: ${(e as Error).message}`);
				return resultado;
			}

			// Sin avance real no hay página siguiente que pedir: evita un bucle
			// infinito si el servidor devolviera `hasMore` sin mover `nextSince`.
			if (!eventos.hasMore || eventos.count === 0 || (cursor ?? 0) <= desde) break;
		}

		return resultado;
	},

	/**
	 * Obtiene los documentos digitalizados (Cédula, Licencia, Firma) de una reserva web.
	 * Primero busca en la caché local; si no están, los descarga bajo demanda desde la Web API.
	 */
	obtenerDocumentosReserva: async (
		code: string,
		sessionId?: string,
		customUrl?: string,
		customToken?: string
	): Promise<{
		ok: boolean;
		code?: string;
		docPhotoUrl?: string | null;
		licensePhotoUrl?: string | null;
		signatureDataUrl?: string | null;
		customer?: {
			fullName: string;
			docNumber: string;
			docType?: string;
			license?: string | null;
			phone: string;
			email: string;
		};
		error?: string;
	}> => {
		const cleanCode = code.trim();
		if (!cleanCode) return { ok: false, error: 'Código de reserva no especificado' };

		// 1. Revisar caché local
		if (typeof window !== 'undefined') {
			try {
				const cache = localStorage.getItem(`dinamo.docs.${cleanCode}`);
				if (cache) {
					const parsed = JSON.parse(cache);
					return { ok: true, ...parsed };
				}
			} catch {
				// error leyendo cache, continuar con fetch
			}
		}

		// 2. Consultar a la Web API
		try {
			const config = await getSyncConfig(sessionId);
			const syncUrl = customUrl || config.url;
			const syncToken = customToken || config.token;
			if (!syncToken) {
				return { ok: false, error: 'Falta configurar [web_sync].token en config.ini' };
			}

			const res = await fetch(`${syncUrl}?code=${encodeURIComponent(cleanCode)}`, {
				headers: {
					'x-sync-token': syncToken
				}
			});

			const data = await parseJsonSafe(res);
			if (res.ok && data?.ok && data.reservation) {
				const r = data.reservation as WebReservation;
				const resultado = {
					ok: true,
					code: r.code,
					docPhotoUrl: r.docPhotoUrl,
					licensePhotoUrl: r.licensePhotoUrl,
					signatureDataUrl: r.signatureDataUrl,
					customer: r.customer
				};

				// Guardar en caché local
				if (typeof window !== 'undefined') {
					try {
						localStorage.setItem(`dinamo.docs.${cleanCode}`, JSON.stringify(resultado));
					} catch {
						// ignorar fallo de cuota
					}
				}

				return resultado;
			}
			return {
				ok: false,
				error:
					(data?.error as string | undefined) || 'No se encontraron documentos para esta reserva'
			};
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	}
};
