// src/lib/api/syncWeb.test.ts — Tests del feed incremental y del backfill inicial
//
// Regresión cubierta: el histórico de la web solo trae `desktopRef` legacy
// (`DESK-######`, anterior al ACK `RES-FB-*`). La primera pasada guardaba
// `WEB_RESERVA_PAGO.id_reserva = NULL` y el primer evento nuevo de esa misma
// reserva creaba una reserva duplicada en Firebird.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tauri } from '../../test/tauri';
import {
	ESTADO_WEB_CANCELADA_CON_RENTA,
	confirmarDevolucionWeb,
	esCanceladaPendienteRevision,
	instanteDevolucion,
	syncWebApi,
	type AckPendienteWeb,
	type PagoWeb,
	type WebReservation
} from './syncWeb';
import { ejecutarCicloSyncWeb } from './syncWebPoller';

const URL_FEED = 'http://web.test/api/sync';
const MARCA_ORIGEN =
	'[ORIGEN: WEB - WEB-ABC123]\nPago: PAGADA ONLINE Place to Pay (VISA •••• 4242)';

interface ReservaLocalFalsa {
	id: number;
	observaciones: string | null;
}

interface LoteFeed {
	nextSince: number;
	reservations: WebReservation[];
}

interface BackendFalso {
	reservasLocales: ReservaLocalFalsa[];
	pagos: Map<string, PagoWeb>;
	creadas: { id: number; observaciones: string; abono: string }[];
	/** Ids locales que el ERP anuló por cancelación en la web. */
	canceladas: number[];
	/** Filas que el ciclo dejó en la bitácora (`auditoria`). */
	bitacoraCancelaciones: { idReserva: number; codigo: string; motivo?: string }[];
	pedidos: number[];
	cursorGuardado: number[];
	listados: number;
	/** Cuerpos de los POST de ACK recibidos por la web falsa. */
	acks: Record<string, unknown>[];
	/** Cola persistida de ACK pendientes (simula WEB_SYNC_ACK_PENDIENTE). */
	acksPendientes: AckPendienteWeb[];
	/** Cuerpos que el cliente envió a `sync_web_guardar_ack_pendiente`. */
	acksEscritos: AckPendienteWeb[];
	/** `sessionId` con los que se pidió `sync_web_obtener_config`. */
	configSessions: (string | undefined)[];
	/** Reservas que devuelve el flujo clásico `?pending=true`. */
	pendientesWeb: WebReservation[];
	fetch: ReturnType<typeof vi.fn>;
}

interface OpcionesBackend {
	cursorInicial?: number | null;
	reservasLocales?: ReservaLocalFalsa[];
	/** Primeros ACK que la web falsa rechaza (HTTP `ackStatus`) antes de aceptar. */
	ackFallos?: number;
	ackStatus?: number;
	/** Texto que la web pone en `error` al rechazar el ACK (p. ej. el 409). */
	ackMotivo?: string;
	/** `codigo` del contrato que la web añade al rechazo (errores de la devolución). */
	ackCodigo?: string;
	/** Cola de ACK pendientes con la que arranca el backend (como tras reiniciar). */
	acksPendientes?: AckPendienteWeb[];
	/** El ACK no responde: solo se rechaza cuando el AbortSignal lo corta. */
	ackCuelga?: boolean;
	/** Firebird se niega a anular (p. ej. contrato ya completado). */
	cancelarFalla?: boolean;
	/** La reserva ya estaba cancelada en el mostrador (`cancelada: false`). */
	cancelarIdempotente?: boolean;
	/** Id de reserva local que tiene una renta en curso en el mostrador. */
	rentaActivaParaReserva?: number;
	/** El POST del ACK salta el reloj 9 s: agota el presupuesto del ciclo. */
	ackSaltaReloj?: boolean;
	/** Reservas que devuelve el flujo clásico `?pending=true`. */
	pendientesWeb?: WebReservation[];
}

function respuesta(cuerpo: unknown): Response {
	return {
		ok: true,
		status: 200,
		text: async () => JSON.stringify(cuerpo)
	} as unknown as Response;
}

function reservaWeb(extra: Partial<WebReservation> = {}): WebReservation {
	return {
		id: 'web-1',
		code: 'WEB-ABC123',
		status: 'CONFIRMADA',
		totalAmount: 450000,
		blockingAmount: 500000,
		days: 3,
		pickupDate: '2026-11-01',
		returnDate: '2026-11-04',
		pickupTime: '10:00',
		returnTime: '10:00',
		pickupLocation: 'Aeropuerto',
		returnLocation: 'Aeropuerto',
		insurancePlan: 'TOTAL',
		synced: true,
		desktopRef: 'DESK-000137',
		syncRevision: 10,
		customer: {
			id: 'cli-1',
			docNumber: '1020304050',
			docType: 'CC',
			fullName: 'Ana Perez',
			names: 'Ana',
			lastnames: 'Perez',
			email: 'ana@example.com',
			phone: '3001234567',
			hotel: null,
			license: null,
			desktopId: null
		},
		vehicle: { id: 'veh-1', name: 'SUV', plate: 'ABC123', image: 'suv.jpg' },
		payment: {
			status: 'APROBADO',
			cardBrand: 'VISA',
			cardLast4: '4242',
			token: 'tk-1',
			tokenStatus: 'OK',
			tokenValidUntil: '2026-11-30',
			tokenFranchise: 'visa'
		},
		...extra
	};
}

/** Backend Tauri/Firebird falso + feed HTTP falso para un ciclo de sincronización. */
function montarBackend(lotes: LoteFeed[], opciones: OpcionesBackend = {}): BackendFalso {
	let cursor = opciones.cursorInicial ?? null;
	let indiceLote = 0;
	const backend: BackendFalso = {
		reservasLocales: opciones.reservasLocales ?? [],
		pagos: new Map(),
		creadas: [],
		canceladas: [],
		bitacoraCancelaciones: [],
		pedidos: [],
		cursorGuardado: [],
		listados: 0,
		acks: [],
		acksPendientes: opciones.acksPendientes ?? [],
		acksEscritos: [],
		configSessions: [],
		pendientesWeb: opciones.pendientesWeb ?? [],
		fetch: vi.fn()
	};

	tauri.register('sync_web_obtener_config', (args: any) => {
		backend.configSessions.push(args?.sessionId as string | undefined);
		return { url: URL_FEED, token: 'tok-test' };
	});
	tauri.register('sync_web_leer_cursor', () => cursor);
	tauri.register('sync_web_guardar_cursor', (args: any) => {
		cursor = args.revision as number;
		backend.cursorGuardado.push(cursor);
		return cursor;
	});
	tauri.register('sync_web_obtener_pago', (args: any) => backend.pagos.get(args.idWeb) ?? null);
	tauri.register('sync_web_guardar_pago', (args: any) => {
		backend.pagos.set(args.pago.idWeb, args.pago);
		return args.pago;
	});
	// Vínculos web con su token, del más reciente al más antiguo (los lee la
	// confirmación de la devolución para encontrar el `idWeb` de una reserva).
	tauri.register('sync_web_listar_pagos', () => [...backend.pagos.values()].reverse());
	tauri.register(
		'sync_web_obtener_pago_por_reserva',
		(args: any) =>
			[...backend.pagos.values()].reverse().find((p) => p.idReserva === args.idReserva) ?? null
	);
	tauri.register('listar_reservas', () => {
		backend.listados++;
		return backend.reservasLocales;
	});
	// Cola de ACK persistida (WEB_SYNC_ACK_PENDIENTE): upsert, listado y borrado.
	// Como el repositorio Rust: los ACK con 10 o más intentos salen de la cola.
	tauri.register('sync_web_listar_acks_pendientes', () =>
		backend.acksPendientes.filter((a) => (a.intentos ?? 0) < 10)
	);
	tauri.register('sync_web_guardar_ack_pendiente', (args: any) => {
		// Como el servicio Rust: el contador lo pone el backend y no se reinicia.
		const recibido = args.ack as AckPendienteWeb;
		backend.acksEscritos.push(recibido);
		const previo = backend.acksPendientes.find((a) => a.idWeb === recibido.idWeb);
		const ack = { ...recibido, intentos: (previo?.intentos ?? 0) + 1 };
		backend.acksPendientes = [...backend.acksPendientes.filter((a) => a.idWeb !== ack.idWeb), ack];
		return ack;
	});
	tauri.register('sync_web_borrar_ack_pendiente', (args: any) => {
		backend.acksPendientes = backend.acksPendientes.filter((a) => a.idWeb !== args.idWeb);
		return null;
	});
	tauri.register('listar_clientes', () => []);
	tauri.register('crear_cliente', () => ({ cliente: { id: 7 } }));
	tauri.register('sync_web_registrar_cancelacion', (args: any) => {
		backend.bitacoraCancelaciones.push({
			idReserva: args.idReserva as number,
			codigo: args.codigo as string,
			motivo: args.motivo as string | undefined
		});
		return null;
	});
	tauri.register('rentas_activas', () =>
		opciones.rentaActivaParaReserva
			? [{ id: 7, idReserva: opciones.rentaActivaParaReserva, estado: 'Activa' }]
			: []
	);
	tauri.register('cancelar_reserva', (args: any) => {
		if (opciones.cancelarFalla) {
			throw new Error('No se puede cancelar una reserva ya completada.');
		}
		if (opciones.cancelarIdempotente) {
			return { reserva: { id: args.id, estado: 'Cancelada' }, cancelada: false };
		}
		backend.canceladas.push(args.id as number);
		return { reserva: { id: args.id, estado: 'Cancelada' }, cancelada: true };
	});
	tauri.register('crear_reserva', (args: any) => {
		const observaciones = String(args?.datos?.observaciones ?? '');
		// Simula un fallo de Firebird solo para la reserva marcada como rota.
		if (observaciones.includes('WEB-FALLA')) throw new Error('Firebird no disponible');
		const reserva = { id: 900 + backend.creadas.length, observaciones };
		backend.creadas.push({ ...reserva, abono: String(args?.datos?.abono ?? '') });
		backend.reservasLocales.push(reserva);
		return reserva;
	});

	backend.fetch = vi.fn(async (url: string, init?: RequestInit) => {
		const texto = String(url);
		if (texto.includes('pending=true')) {
			return respuesta({
				ok: true,
				count: backend.pendientesWeb.length,
				reservations: backend.pendientesWeb
			});
		}
		if (texto.includes('?code=')) {
			const code = new URL(texto).searchParams.get('code') ?? '';
			return respuesta({
				ok: true,
				reservation: {
					...reservaWeb({ code }),
					docPhotoUrl: 'https://docs.test/doc.jpg',
					licensePhotoUrl: 'https://docs.test/lic.jpg',
					signatureDataUrl: 'https://docs.test/firma.png'
				}
			});
		}
		if (!texto.includes('/events')) {
			backend.acks.push(JSON.parse(String(init?.body ?? '{}')));
			if (opciones.ackSaltaReloj) {
				vi.setSystemTime(Date.now() + 9_000);
			}
			// Como un fetch real que no responde: se queda colgado hasta que vence
			// el plazo y el AbortSignal lo corta.
			if (opciones.ackCuelga) {
				return new Promise<Response>((_, rechazar) => {
					init?.signal?.addEventListener('abort', () => rechazar(init.signal?.reason));
				});
			}
			// Un ACK puede fallar en la web aunque la reserva ya esté importada.
			if (opciones.ackFallos && backend.acks.length <= opciones.ackFallos) {
				const status = opciones.ackStatus ?? 503;
				return {
					ok: false,
					status,
					text: async () =>
						JSON.stringify({
							ok: false,
							error: opciones.ackMotivo ?? 'base caída',
							...(opciones.ackCodigo ? { codigo: opciones.ackCodigo } : {})
						})
				} as unknown as Response;
			}
			return respuesta({ ok: true });
		}
		const since = Number(new URL(texto).searchParams.get('since') ?? 0);
		backend.pedidos.push(since);
		const lote = lotes[Math.min(indiceLote, lotes.length - 1)];
		indiceLote++;
		return respuesta({
			ok: true,
			since: cursor ?? 0,
			nextSince: lote.nextSince,
			hasMore: false,
			count: lote.reservations.length,
			reservations: lote.reservations
		});
	});
	vi.stubGlobal('fetch', backend.fetch);

	return backend;
}

describe('estado web de cancelación pendiente de revisión', () => {
	it('cabe en la columna ESTADO_WEB (20) y reconoce también el valor legado truncado', () => {
		expect(ESTADO_WEB_CANCELADA_CON_RENTA.length).toBeLessThanOrEqual(20);
		expect(esCanceladaPendienteRevision(ESTADO_WEB_CANCELADA_CON_RENTA)).toBe(true);
		// Las filas escritas por la versión anterior quedaron truncadas a 20.
		expect(esCanceladaPendienteRevision('CANCELADA_PENDIENTE')).toBe(true);
		expect(esCanceladaPendienteRevision('CANCELADA')).toBe(false);
		expect(esCanceladaPendienteRevision(null)).toBe(false);
	});
});

describe('backfill de la primera pasada (desktopRef legacy DESK-*)', () => {
	it('vincula la reserva histórica por su marca de origen y no la duplica al llegar un evento nuevo', async () => {
		const backend = montarBackend(
			[
				{ nextSince: 10, reservations: [reservaWeb()] },
				{ nextSince: 11, reservations: [reservaWeb({ synced: false, syncRevision: 11 })] }
			],
			{ reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }] }
		);

		const primera = await syncWebApi.sincronizarEventos('s-backfill');

		expect(primera.ok).toBe(true);
		expect(primera.importadas).toBe(0);
		expect(primera.cursor).toBe(10);
		expect(backend.creadas).toHaveLength(0);
		// El token se respalda con la reserva local real, no con id nulo.
		expect(backend.pagos.get('web-1')?.idReserva).toBe(42);

		const segundo = await syncWebApi.sincronizarEventos('s-backfill');

		expect(segundo.ok).toBe(true);
		expect(segundo.importadas).toBe(0);
		expect(segundo.cursor).toBe(11);
		expect(backend.creadas).toHaveLength(0);
		expect(backend.pagos.get('web-1')?.idReserva).toBe(42);
	});

	it('repara una fila de pago con id_reserva nulo escrita por la versión anterior', async () => {
		const backend = montarBackend(
			[{ nextSince: 6, reservations: [reservaWeb({ synced: false, syncRevision: 6 })] }],
			{ cursorInicial: 5, reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }] }
		);
		backend.pagos.set('web-1', {
			idWeb: 'web-1',
			codigo: 'WEB-ABC123',
			idReserva: null,
			token: 'tk-1',
			tokenStatus: 'OK',
			tokenValidUntil: '2026-11-30',
			tokenFranchise: 'visa',
			cardBrand: 'VISA',
			cardLast4: '4242',
			estadoWeb: 'CONFIRMADA'
		});

		const resultado = await syncWebApi.sincronizarEventos('s-reparacion');

		expect(resultado.ok).toBe(true);
		expect(resultado.importadas).toBe(0);
		expect(backend.creadas).toHaveLength(0);
		expect(backend.pagos.get('web-1')?.idReserva).toBe(42);
	});

	it('reimporta la reserva cuando el pago apunta a una reserva local ya eliminada', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 6,
					reservations: [reservaWeb({ synced: false, syncRevision: 6, desktopRef: null })]
				},
				{
					nextSince: 7,
					reservations: [reservaWeb({ synced: false, syncRevision: 7, desktopRef: null })]
				}
			],
			// La reserva local con id 42 se eliminó: Firebird ya no la lista.
			{ cursorInicial: 5, reservasLocales: [] }
		);
		backend.pagos.set('web-1', {
			idWeb: 'web-1',
			codigo: 'WEB-ABC123',
			idReserva: 42,
			token: 'tk-1',
			tokenStatus: 'OK',
			tokenValidUntil: '2026-11-30',
			tokenFranchise: 'visa',
			cardBrand: 'VISA',
			cardLast4: '4242',
			estadoWeb: 'CONFIRMADA'
		});

		const resultado = await syncWebApi.sincronizarEventos('s-eliminada');

		// Sin este caso la reserva quedaba «importada» para siempre apuntando a
		// una fila que ya no existe.
		expect(resultado.ok).toBe(true);
		expect(resultado.importadas).toBe(1);
		expect(backend.creadas).toHaveLength(1);
		expect(backend.pagos.get('web-1')?.idReserva).toBe(backend.creadas[0].id);
		// Un solo listado de reservas por ciclo, no uno por evento.
		expect(backend.listados).toBe(1);

		const segundo = await syncWebApi.sincronizarEventos('s-eliminada');

		// El evento repetido ya encuentra el vínculo nuevo y no vuelve a crear.
		expect(segundo.importadas).toBe(0);
		expect(segundo.actualizadas).toBe(1);
		expect(backend.creadas).toHaveLength(1);
		expect(backend.listados).toBe(2);
	});

	it('salta el evento que falla y avanza el cursor para no repetir el lote en cada ciclo', async () => {
		const backend = montarBackend([
			{
				nextSince: 4,
				reservations: [
					reservaWeb({
						id: 'web-falla',
						code: 'WEB-FALLA',
						synced: false,
						syncRevision: 3,
						desktopRef: null
					}),
					reservaWeb({
						id: 'web-ok',
						code: 'WEB-OK',
						synced: false,
						syncRevision: 4,
						desktopRef: null
					})
				]
			},
			{ nextSince: 4, reservations: [] }
		]);

		const primera = await syncWebApi.sincronizarEventos('s-fallo');

		expect(primera.ok).toBe(false);
		expect(primera.errores).toHaveLength(1);
		expect(primera.errores[0]).toContain('WEB-FALLA');
		// El evento roto no impide importar el resto del mismo lote.
		expect(primera.importadas).toBe(1);
		expect(primera.cursor).toBe(4);
		expect(backend.cursorGuardado).toEqual([4]);

		await syncWebApi.sincronizarEventos('s-fallo');

		// El siguiente ciclo pide desde la revisión alcanzada, no desde 0:
		// el histórico no se repite mientras el fallo persiste.
		expect(backend.pedidos).toEqual([0, 4]);
	});

	it('anula en la primera pasada una reserva histórica que la web canceló', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ status: 'CANCELADA', synced: true, syncRevision: 12 })]
				}
			],
			{ reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }] }
		);

		const resultado = await syncWebApi.sincronizarEventos('s-primera-cancelada');

		expect(resultado.ok).toBe(true);
		expect(resultado.canceladas).toBe(1);
		expect(backend.canceladas).toEqual([42]);
		expect(backend.creadas).toHaveLength(0);
	});

	it('refresca token y estado en la primera pasada aunque el vínculo no cambie', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 10,
					reservations: [
						reservaWeb({
							synced: true,
							syncRevision: 10,
							payment: {
								status: 'APROBADO',
								cardBrand: 'VISA',
								cardLast4: '4242',
								token: 'tk-2',
								tokenStatus: 'EXPIRADO',
								tokenValidUntil: '2026-12-01',
								tokenFranchise: 'visa'
							}
						})
					]
				}
			],
			{ reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }] }
		);
		backend.pagos.set('web-1', {
			idWeb: 'web-1',
			codigo: 'WEB-ABC123',
			idReserva: 42,
			token: 'tk-1',
			tokenStatus: 'OK',
			tokenValidUntil: '2026-11-30',
			tokenFranchise: 'visa',
			cardBrand: 'VISA',
			cardLast4: '4242',
			estadoWeb: 'CONFIRMADA'
		});

		const resultado = await syncWebApi.sincronizarEventos('s-primera-token');

		expect(resultado.ok).toBe(true);
		expect(resultado.actualizadas).toBe(1);
		expect(backend.pagos.get('web-1')).toMatchObject({
			idReserva: 42,
			token: 'tk-2',
			tokenStatus: 'EXPIRADO'
		});
		expect(backend.creadas).toHaveLength(0);
	});

	it('reconstruye el índice en cada ciclo: un pago perdido no duplica la reserva', async () => {
		const backend = montarBackend([
			{
				nextSince: 2,
				reservations: [
					reservaWeb({
						id: 'web-nueva',
						code: 'WEB-NUEVA',
						synced: false,
						syncRevision: 2,
						desktopRef: null
					})
				]
			}
		]);

		await syncWebApi.sincronizarEventos('s-indice');
		expect(backend.creadas).toHaveLength(1);
		expect(backend.listados).toBe(1);

		// El guardado del pago se perdió: el evento vuelve sin `idReserva` y solo
		// la marca de origen puede vincularlo con la reserva ya creada.
		backend.pagos.clear();
		await syncWebApi.sincronizarEventos('s-indice');

		expect(backend.creadas).toHaveLength(1);
		expect(backend.listados).toBe(2);
	});
});

describe('ACK de importarReserva a la web', () => {
	function pago(idReserva: number): PagoWeb {
		return {
			idWeb: 'web-1',
			codigo: 'WEB-ABC123',
			idReserva,
			token: 'tk-1',
			tokenStatus: 'OK',
			tokenValidUntil: '2026-11-30',
			tokenFranchise: 'visa',
			cardBrand: 'VISA',
			cardLast4: '4242',
			estadoWeb: 'CONFIRMADA'
		};
	}

	it('reintenta el envío y confirma en cuanto la web responde', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 2,
					reservations: [reservaWeb({ synced: false, syncRevision: 2, desktopRef: null })]
				}
			],
			{ ackFallos: 1 }
		);

		const resultado = await syncWebApi.sincronizarEventos('s-ack');

		expect(resultado.ok).toBe(true);
		expect(resultado.importadas).toBe(1);
		expect(resultado.errores).toEqual([]);
		// Un 503 no se da por perdido: el segundo intento confirma la importación.
		expect(backend.acks).toHaveLength(2);
		expect(backend.acks[0]).toEqual({
			entity: 'RESERVATION',
			entityId: 'web-1',
			desktopRef: 'RES-FB-900',
			desktopCustomerId: 7
		});
		expect(backend.acks[1]).toEqual(backend.acks[0]);
	});

	it('deja constancia cuando la web no confirma tras los reintentos, sin perder la importación', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 2,
					reservations: [reservaWeb({ synced: false, syncRevision: 2, desktopRef: null })]
				}
			],
			{ ackFallos: 99 }
		);

		const resultado = await syncWebApi.sincronizarEventos('s-ack-falla');

		// La reserva quedó en Firebird y con su token: el ACK no la revierte.
		expect(resultado.importadas).toBe(1);
		expect(backend.creadas).toHaveLength(1);
		expect(backend.pagos.get('web-1')?.idReserva).toBe(900);
		// El envío y sus dos reintentos, y el motivo a la vista del operador.
		expect(backend.acks).toHaveLength(3);
		expect(resultado.errores).toHaveLength(1);
		expect(resultado.errores[0]).toContain('WEB-ABC123');
		expect(resultado.errores[0]).toContain('ACK');
		expect(resultado.errores[0]).toContain('HTTP 503');
	});

	it('no reintenta un rechazo definitivo de la web (401)', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 2,
					reservations: [reservaWeb({ synced: false, syncRevision: 2, desktopRef: null })]
				}
			],
			{ ackFallos: 99, ackStatus: 401 }
		);

		const resultado = await syncWebApi.sincronizarEventos('s-ack-401');

		expect(backend.acks).toHaveLength(1);
		expect(resultado.errores[0]).toContain('HTTP 401');
	});

	it('reenvía el ACK en la pasada siguiente mientras la web siga en `synced: false`', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 6,
					reservations: [reservaWeb({ synced: false, syncRevision: 6, desktopRef: null })]
				},
				{
					nextSince: 7,
					reservations: [reservaWeb({ synced: false, syncRevision: 7, desktopRef: null })]
				}
			],
			{
				cursorInicial: 5,
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				ackFallos: 3
			}
		);
		backend.pagos.set('web-1', pago(42));

		// Primer ciclo: los tres intentos del ACK fallan y queda registrado.
		const primero = await syncWebApi.sincronizarEventos('s-ack-reintento');

		expect(primero.actualizadas).toBe(1);
		expect(primero.errores).toHaveLength(1);
		expect(backend.acks).toHaveLength(3);

		// Segundo ciclo: la web sigue dando la reserva por no sincronizada, así
		// que se vuelve a confirmar sin reimportarla.
		const segundo = await syncWebApi.sincronizarEventos('s-ack-reintento');

		expect(segundo.errores).toEqual([]);
		expect(backend.acks).toHaveLength(4);
		expect(backend.acks[3]).toMatchObject({ entityId: 'web-1', desktopRef: 'RES-FB-42' });
		expect(backend.creadas).toHaveLength(0);
	});

	it('no reenvía el ACK de una reserva que la web ya da por sincronizada', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 7,
					reservations: [reservaWeb({ synced: true, syncRevision: 7 })]
				}
			],
			{ cursorInicial: 5, reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }] }
		);
		backend.pagos.set('web-1', pago(42));

		const resultado = await syncWebApi.sincronizarEventos('s-ack-sincronizada');

		expect(resultado.actualizadas).toBe(1);
		expect(backend.acks).toHaveLength(0);
	});

	it('acota el tiempo de ACK del ciclo: las últimas reservas esperan a la pasada siguiente', async () => {
		vi.useFakeTimers();
		try {
			// Doce reservas con ACK siempre fallido: sin tope serían 36 intentos con
			// sus esperas y el ciclo se comería el intervalo de 15 min del poller.
			const reservas = Array.from({ length: 12 }, (_, i) =>
				reservaWeb({
					id: `web-${i}`,
					code: `WEB-PRESUPUESTO-${i}`,
					synced: false,
					syncRevision: i + 2,
					desktopRef: null
				})
			);
			const backend = montarBackend([{ nextSince: 13, reservations: reservas }], {
				ackFallos: Number.MAX_SAFE_INTEGER
			});

			const ciclo = syncWebApi.sincronizarEventos('s-presupuesto');
			// Las esperas entre reintentos son timers: hay que dejarlas correr.
			await vi.advanceTimersByTimeAsync(30_000);
			const resultado = await ciclo;

			// El tope no pierde ninguna importación: solo aplaza confirmaciones.
			expect(resultado.importadas).toBe(12);
			expect(backend.creadas).toHaveLength(12);
			expect(backend.acks.length).toBeLessThan(12 * 3);
			// La última reserva ni se intenta: la web la seguirá dando por no
			// sincronizada y el siguiente ciclo la confirmará.
			expect(backend.acks.some((ack) => ack.entityId === 'web-11')).toBe(false);
			// La reserva aplazada no se encola ni gasta intento: se confirma en el
			// ciclo siguiente sin consumir el límite de 10 de la cola.
			expect(backend.acksPendientes.some((a) => a.idWeb === 'web-11')).toBe(false);
			expect(backend.acksEscritos.some((a) => a.idWeb === 'web-11')).toBe(false);
			// Las que sí se intentaron y fallaron quedan con 1 intento, no con 3.
			for (const ack of backend.acksEscritos) {
				expect(backend.acksPendientes.find((p) => p.idWeb === ack.idWeb)?.intentos).toBe(1);
			}
			expect(
				resultado.errores.filter((e) => e.includes('presupuesto de ACK del ciclo agotado'))
			).not.toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('cola de ACK pendientes (WEB_SYNC_ACK_PENDIENTE)', () => {
	const PENDIENTE: AckPendienteWeb = {
		idWeb: 'web-1',
		codigo: 'WEB-ABC123',
		idReserva: 42,
		intentos: 2,
		ultimoError: 'HTTP 503'
	};

	it('reintenta al inicio del ciclo lo que quedó en la cola y la vacía al confirmarse', async () => {
		// Como tras reiniciar la app: la reserva no vuelve a aparecer en el feed.
		const backend = montarBackend([{ nextSince: 6, reservations: [] }], {
			cursorInicial: 5,
			acksPendientes: [{ ...PENDIENTE }]
		});

		const resultado = await syncWebApi.sincronizarEventos('s-cola');

		expect(resultado.ok).toBe(true);
		expect(backend.acks).toEqual([
			{ entity: 'RESERVATION', entityId: 'web-1', desktopRef: 'RES-FB-42' }
		]);
		expect(backend.acksPendientes).toHaveLength(0);
	});

	it('si el reintento vuelve a fallar, la fila sigue con un intento más', async () => {
		const backend = montarBackend([{ nextSince: 6, reservations: [] }], {
			cursorInicial: 5,
			ackFallos: 99,
			acksPendientes: [{ ...PENDIENTE }]
		});

		const resultado = await syncWebApi.sincronizarEventos('s-cola-falla');

		expect(backend.acksPendientes).toHaveLength(1);
		expect(backend.acksPendientes[0]).toMatchObject({
			idWeb: 'web-1',
			codigo: 'WEB-ABC123',
			idReserva: 42,
			intentos: 3,
			ultimoError: 'HTTP 503'
		});
		expect(resultado.errores.join(' ')).toContain('ACK pendientes');
	});

	it('no reinicia el contador de intentos al reencolar', async () => {
		const backend = montarBackend([{ nextSince: 6, reservations: [] }], {
			cursorInicial: 5,
			ackFallos: 99,
			acksPendientes: [{ ...PENDIENTE, intentos: 7 }]
		});

		await syncWebApi.sincronizarEventos('s-cola-contador');

		// El cliente no manda `intentos`: lo suma el backend (7 + 1), que es lo que
		// hace valer el límite de reintentos.
		expect(backend.acksEscritos).toHaveLength(1);
		expect(backend.acksEscritos[0]).not.toHaveProperty('intentos');
		expect(backend.acksPendientes[0].intentos).toBe(8);
	});

	it('un ACK que falla al importar queda en la cola para el siguiente arranque', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 2,
					reservations: [reservaWeb({ synced: false, syncRevision: 2, desktopRef: null })]
				}
			],
			{ ackFallos: 3 }
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cola-import');

		expect(resultado.importadas).toBe(1);
		expect(backend.acksPendientes).toEqual([
			{
				idWeb: 'web-1',
				codigo: 'WEB-ABC123',
				idReserva: 900,
				idCliente: 7,
				intentos: 1,
				ultimoError: 'HTTP 503'
			}
		]);
	});

	it('no repite el ACK que la cola ya confirmó en el mismo ciclo', async () => {
		// El feed vuelve a traer la reserva en `synced: false`, pero el ACK de la
		// cola ya se envió en este ciclo: no se duplica el POST.
		const backend = montarBackend(
			[
				{
					nextSince: 6,
					reservations: [reservaWeb({ synced: false, syncRevision: 6, desktopRef: null })]
				}
			],
			{
				cursorInicial: 5,
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				acksPendientes: [{ ...PENDIENTE }]
			}
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cola-sin-duplicar');

		expect(resultado.actualizadas).toBe(1);
		expect(backend.acks).toHaveLength(1);
		expect(backend.acksPendientes).toHaveLength(0);
	});
	it('con presupuesto agotado deja el ACK en la cola sin gastar intento', async () => {
		vi.useFakeTimers();
		try {
			const backend = montarBackend([{ nextSince: 6, reservations: [] }], {
				cursorInicial: 5,
				ackFallos: 99,
				ackSaltaReloj: true,
				acksPendientes: [
					{ ...PENDIENTE },
					{ ...PENDIENTE, idWeb: 'web-2', codigo: 'WEB-OTRA', idReserva: 43, intentos: 2 }
				]
			});

			const ciclo = syncWebApi.sincronizarEventos('s-cola-presupuesto');
			await vi.advanceTimersByTimeAsync(10_000);
			const resultado = await ciclo;

			// El primero consumió el presupuesto con su primer intento; el segundo ni se envía.
			expect(backend.acks.map((a) => a.entityId)).toEqual(['web-1']);
			expect(backend.acksEscritos.map((a) => a.idWeb)).toEqual(['web-1']);
			expect(backend.acksPendientes.find((a) => a.idWeb === 'web-1')?.intentos).toBe(3);
			expect(backend.acksPendientes.find((a) => a.idWeb === 'web-2')?.intentos).toBe(2);
			expect(backend.acksEscritos.some((a) => a.idWeb === 'web-2')).toBe(false);
			expect(resultado.errores.join(' ')).toContain('presupuesto de ACK agotado');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('plazo de las peticiones web (AbortSignal)', () => {
	const plazoReal = AbortSignal.timeout.bind(AbortSignal);

	/** Sirve un plazo real de 15 s recortado a 10 ms: el test no espera. */
	function plazoCorto(): void {
		vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms?: number) =>
			plazoReal(Math.min(ms ?? 0, 10))
		);
	}

	/** Fetch que no responde nunca: solo se rechaza cuando vence el plazo. */
	function fetchColgado(): ReturnType<typeof vi.fn> {
		const fetch = vi.fn(
			(_url: string, init?: RequestInit) =>
				new Promise<Response>((_, rechazar) => {
					init?.signal?.addEventListener('abort', () => rechazar(init.signal?.reason));
				})
		);
		vi.stubGlobal('fetch', fetch);
		return fetch;
	}

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('consultarEventos devuelve ok:false con el error cuando el feed no responde', async () => {
		plazoCorto();
		fetchColgado();

		const res = await syncWebApi.consultarEventos(0, 100, URL_FEED, 'tok-test');

		expect(res.ok).toBe(false);
		expect(res.error).toMatch(/abort|timeout/i);
		expect(res.reservations).toEqual([]);
	});

	it('el ACK cuenta el plazo vencido como intento fallido, reintenta y no deja el ciclo en vuelo', async () => {
		plazoCorto();
		const backend = montarBackend(
			[
				{
					nextSince: 2,
					reservations: [reservaWeb({ synced: false, syncRevision: 2, desktopRef: null })]
				}
			],
			{ ackCuelga: true }
		);

		const resultado = await ejecutarCicloSyncWeb('s-plazo');

		// La importación se completa igualmente y el ACK gastó sus tres intentos.
		expect(resultado.importadas).toBe(1);
		expect(backend.acks).toHaveLength(3);
		expect(resultado.errores).toHaveLength(1);
		expect(resultado.errores[0]).toContain('WEB-ABC123');
		expect(resultado.errores[0]).toMatch(/abort|timeout/i);
		// Y queda en la cola para el ciclo siguiente, no se pierde.
		expect(backend.acksPendientes).toHaveLength(1);

		// `enCurso` quedó libre: el siguiente ciclo vuelve a pedir el feed en vez de
		// devolver la promesa de la petición colgada.
		await ejecutarCicloSyncWeb('s-plazo');
		expect(backend.pedidos).toHaveLength(2);
	});
});

describe('feed — reservas PENDIENTE y pago real', () => {
	it('no importa una PENDIENTE ni envía ACK, y la importa cuando la web la cobra', async () => {
		const backend = montarBackend([
			{
				nextSince: 2,
				reservations: [
					reservaWeb({
						status: 'PENDIENTE',
						synced: false,
						syncRevision: 2,
						desktopRef: null,
						payment: { status: 'PENDIENTE' }
					})
				]
			},
			{
				nextSince: 3,
				reservations: [
					reservaWeb({ status: 'PAGADA', synced: false, syncRevision: 3, desktopRef: null })
				]
			}
		]);

		const primero = await syncWebApi.sincronizarEventos('s-pendiente');

		expect(primero.ok).toBe(true);
		expect(primero.importadas).toBe(0);
		expect(primero.errores).toEqual([]);
		expect(primero.cursor).toBe(2);
		expect(backend.creadas).toHaveLength(0);
		expect(backend.acks).toHaveLength(0);
		expect(backend.pagos.has('web-1')).toBe(false);

		const segundo = await syncWebApi.sincronizarEventos('s-pendiente');

		expect(segundo.ok).toBe(true);
		expect(segundo.importadas).toBe(1);
		expect(backend.creadas).toHaveLength(1);
		expect(backend.creadas[0].abono).toBe('450000');
		expect(backend.creadas[0].observaciones).toContain('PAGADA ONLINE');
	});

	it('no marca como pagada una reserva sin pago aprobado', async () => {
		const backend = montarBackend([
			{
				nextSince: 2,
				reservations: [
					reservaWeb({
						status: 'CONFIRMADA',
						synced: false,
						syncRevision: 2,
						desktopRef: null,
						payment: { status: 'RECHAZADO' }
					})
				]
			}
		]);

		const resultado = await syncWebApi.sincronizarEventos('s-sin-pago');

		expect(resultado.importadas).toBe(1);
		expect(backend.creadas[0].abono).toBe('0');
		expect(backend.creadas[0].observaciones).not.toContain('PAGADA ONLINE');
	});

	it('el flujo clásico de pendientes no ofrece reservas PENDIENTE', async () => {
		montarBackend([], {
			pendientesWeb: [
				reservaWeb({ id: 'web-p', code: 'WEB-PEND', status: 'PENDIENTE' }),
				reservaWeb({ id: 'web-c', code: 'WEB-CONF', status: 'CONFIRMADA' })
			]
		});

		const res = await syncWebApi.consultarPendientes();

		expect(res.ok).toBe(true);
		expect(res.reservations.map((r) => r.id)).toEqual(['web-c']);
		expect(res.count).toBe(1);
	});
});

describe('feed — cancelaciones en la web', () => {
	it('anula la reserva local en vez de importarla y no envía ACK', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ status: 'CANCELADA', syncRevision: 12 })]
				}
			],
			{ cursorInicial: 10, reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }] }
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cancelada');

		expect(resultado.ok).toBe(true);
		expect(resultado.canceladas).toBe(1);
		expect(resultado.importadas).toBe(0);
		expect(backend.creadas).toHaveLength(0);
		expect(backend.canceladas).toEqual([42]);
		// La bitácora deja la reserva y el código web de la cancelación aplicada.
		expect(backend.bitacoraCancelaciones).toEqual([{ idReserva: 42, codigo: 'WEB-ABC123' }]);
		// El espejo del pago queda con el estado nuevo, sin contrato que confirmar.
		expect(backend.pagos.get('web-1')?.estadoWeb).toBe('CANCELADA');
		expect(backend.acks).toHaveLength(0);
	});

	it('una cancelación de algo que nunca se importó no crea ni anula nada', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ status: 'CANCELADA', syncRevision: 12 })]
				}
			],
			{ cursorInicial: 10 }
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cancelada-sin-local');

		expect(resultado.canceladas).toBe(0);
		expect(resultado.errores).toEqual([]);
		expect(backend.canceladas).toEqual([]);
		expect(backend.creadas).toHaveLength(0);
	});
});

describe('feed — cancelación que Firebird no puede aplicar', () => {
	it('deja el error visible y el espejo en CANCELADA, sin importar la reserva', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ status: 'CANCELADA', syncRevision: 12 })]
				}
			],
			{
				cursorInicial: 10,
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				cancelarFalla: true
			}
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cancelada-completada');

		expect(resultado.ok).toBe(false);
		expect(resultado.canceladas).toBe(0);
		expect(backend.canceladas).toEqual([]);
		expect(resultado.errores[0]).toContain('WEB-ABC123');
		expect(resultado.errores[0]).toContain('no se pudo anular');
		// La bitácora guarda la reserva y el motivo: el espejo solo dice CANCELADA.
		expect(backend.bitacoraCancelaciones).toEqual([
			{
				idReserva: 42,
				codigo: 'WEB-ABC123',
				motivo: 'no se pudo anular en el mostrador: No se puede cancelar una reserva ya completada.'
			}
		]);
		// El cursor ya avanzó: la única constancia es el espejo del pago.
		expect(backend.pagos.get('web-1')?.estadoWeb).toBe('CANCELADA');
		expect(backend.creadas).toHaveLength(0);
	});
});

describe('feed — vínculo en conflicto (pago vs desktopRef de la web)', () => {
	const pago = (extra: Partial<PagoWeb> = {}): PagoWeb => ({
		idWeb: 'web-1',
		codigo: 'WEB-ABC123',
		idReserva: 42,
		token: 'tk-1',
		tokenStatus: 'OK',
		tokenValidUntil: '2026-11-30',
		tokenFranchise: 'visa',
		cardBrand: 'VISA',
		cardLast4: '4242',
		estadoWeb: 'CONFIRMADA',
		...extra
	});

	it('no importa ni reasigna si el pago y el desktopRef de la web están vivos y difieren', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ desktopRef: 'RES-FB-99', synced: false, syncRevision: 12 })]
				}
			],
			{
				cursorInicial: 10,
				reservasLocales: [
					{ id: 42, observaciones: MARCA_ORIGEN },
					{ id: 99, observaciones: '[ORIGEN: WEB - WEB-OTRA]' }
				]
			}
		);
		backend.pagos.set('web-1', pago());

		const resultado = await syncWebApi.sincronizarEventos('s-conflicto');

		expect(resultado.ok).toBe(false);
		expect(resultado.importadas).toBe(0);
		expect(resultado.actualizadas).toBe(0);
		expect(resultado.errores[0]).toContain('vínculo en conflicto');
		// No se crea nada, no se reasigna el pago y no se manda ACK.
		expect(backend.creadas).toHaveLength(0);
		expect(backend.pagos.get('web-1')?.idReserva).toBe(42);
		expect(backend.acks).toHaveLength(0);
	});

	it('repara el vínculo cuando la reserva del pago ya no existe en Firebird', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ desktopRef: 'RES-FB-99', synced: false, syncRevision: 12 })]
				}
			],
			{
				cursorInicial: 10,
				reservasLocales: [{ id: 99, observaciones: '[ORIGEN: WEB - WEB-OTRA]' }]
			}
		);
		backend.pagos.set('web-1', pago({ idReserva: 42 }));

		const resultado = await syncWebApi.sincronizarEventos('s-reparacion-vinculo');

		expect(resultado.ok).toBe(true);
		expect(resultado.actualizadas).toBe(1);
		expect(backend.pagos.get('web-1')?.idReserva).toBe(99);
		expect(backend.acks.at(-1)).toMatchObject({ desktopRef: 'RES-FB-99' });
	});
});

describe('feed — cancelación web con renta en curso en el mostrador', () => {
	it('no anula la reserva y la deja marcada como pendiente de revisión', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ status: 'CANCELADA', syncRevision: 12 })]
				}
			],
			{
				cursorInicial: 10,
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				rentaActivaParaReserva: 42
			}
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cancelada-con-renta');

		// No es un fallo del ciclo, pero sí algo que alguien debe mirar.
		expect(resultado.ok).toBe(true);
		expect(resultado.canceladas).toBe(0);
		expect(resultado.requierenRevision).toBe(1);
		expect(backend.canceladas).toEqual([]);
		expect(backend.creadas).toHaveLength(0);
		expect(backend.bitacoraCancelaciones).toEqual([
			{ idReserva: 42, codigo: 'WEB-ABC123', motivo: 'renta activa en el mostrador' }
		]);
		expect(resultado.errores[0]).toContain('renta activa');
		expect(resultado.errores[0]).toContain('pendiente de revisión');
		// La señal queda persistida junto al vínculo, no solo en el ciclo.
		expect(backend.pagos.get('web-1')?.estadoWeb).toBe(ESTADO_WEB_CANCELADA_CON_RENTA);
		expect(backend.pagos.get('web-1')?.idReserva).toBe(42);
	});

	it('si la reserva ya estaba cancelada no avisa ni escribe en la bitácora', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ status: 'CANCELADA', syncRevision: 12 })]
				}
			],
			{
				cursorInicial: 10,
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				cancelarIdempotente: true
			}
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cancelada-ya');

		// El estado ya era el deseado: ni cuenta como anulada, ni es un error, ni
		// deja una fila que parezca una cancelación rechazada.
		expect(resultado.canceladas).toBe(0);
		expect(resultado.errores).toEqual([]);
		expect(backend.bitacoraCancelaciones).toHaveLength(0);
		expect(backend.pagos.get('web-1')?.estadoWeb).toBe('CANCELADA');
	});

	it('una renta de otra reserva no impide anular', async () => {
		const backend = montarBackend(
			[
				{
					nextSince: 12,
					reservations: [reservaWeb({ status: 'CANCELADA', syncRevision: 12 })]
				}
			],
			{
				cursorInicial: 10,
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				rentaActivaParaReserva: 99
			}
		);

		const resultado = await syncWebApi.sincronizarEventos('s-cancelada-otra-renta');

		expect(resultado.canceladas).toBe(1);
		expect(resultado.requierenRevision).toBe(0);
		expect(backend.canceladas).toEqual([42]);
		expect(backend.pagos.get('web-1')?.estadoWeb).toBe('CANCELADA');
	});
});

describe('feed — la web rechaza el ACK con 409 (vínculo ya fijado)', () => {
	const MOTIVO_RESERVA =
		'La reserva WEB-ABC123 ya está vinculada a RES-FB-7. El ACK con RES-FB-42 no se aplicó.';

	it('avisa con el motivo de la web, no reintenta y no lo encola', async () => {
		const backend = montarBackend(
			[{ nextSince: 11, reservations: [reservaWeb({ synced: false, syncRevision: 11 })] }],
			{
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				ackFallos: 99,
				ackStatus: 409,
				ackMotivo: MOTIVO_RESERVA
			}
		);

		const resultado = await syncWebApi.sincronizarEventos('s-ack-409');

		// Un solo intento: reintentar un 409 daría el mismo 409.
		expect(backend.acks).toHaveLength(1);
		// Ni se encola ni se da por confirmado.
		expect(backend.acksEscritos).toHaveLength(0);
		expect(backend.acksPendientes).toHaveLength(0);
		const aviso = resultado.errores.join(' | ');
		expect(aviso).toContain('ya está vinculada a RES-FB-7');
		expect(aviso).toContain('no se reintentará');
	});

	it('saca de la cola el ACK pendiente que la web rechaza con 409', async () => {
		const backend = montarBackend([{ nextSince: 11, reservations: [] }], {
			cursorInicial: 10,
			acksPendientes: [
				{
					idWeb: 'web-1',
					codigo: 'WEB-ABC123',
					idReserva: 42,
					idCliente: 7,
					intentos: 1,
					ultimoError: 'HTTP 503'
				}
			],
			ackFallos: 99,
			ackStatus: 409,
			ackMotivo: 'El cliente 1020304050 ya está vinculado a 7. El ACK con 9 no se aplicó.'
		});

		const resultado = await syncWebApi.sincronizarEventos('s-cola-409');

		// Reintentarlo en cada ciclo gastaría peticiones para siempre: sale de la cola.
		expect(backend.acksPendientes).toHaveLength(0);
		expect(backend.acksEscritos).toHaveLength(0);
		expect(backend.acks).toHaveLength(1);
		const aviso = resultado.errores.join(' | ');
		expect(aviso).toContain('ya está vinculado a 7');
		expect(aviso).toContain('no se reintentará');
	});

	it('un 503 sí vuelve a la cola: solo el 409 es definitivo', async () => {
		const backend = montarBackend(
			[{ nextSince: 11, reservations: [reservaWeb({ synced: false, syncRevision: 11 })] }],
			{
				reservasLocales: [{ id: 42, observaciones: MARCA_ORIGEN }],
				ackFallos: 3,
				ackStatus: 503
			}
		);

		const resultado = await syncWebApi.sincronizarEventos('s-ack-503');

		expect(backend.acks).toHaveLength(3);
		expect(backend.acksEscritos).toHaveLength(1);
		expect(backend.acksPendientes).toHaveLength(1);
		expect(resultado.errores.join(' | ')).toContain('se reintentará');
	});
});

describe('devolución real de la reserva a la web (returnedAt)', () => {
	const PAGO: PagoWeb = {
		idWeb: 'web-1',
		codigo: 'WEB-ABC123',
		idReserva: 42,
		token: 'tk-1',
		tokenStatus: 'OK',
		tokenValidUntil: '2026-11-30',
		tokenFranchise: 'visa',
		cardBrand: 'VISA',
		cardLast4: '4242',
		estadoWeb: 'PAGADA'
	};

	it('compone el instante con la hora del cierre y lo envía en UTC', () => {
		const iso = instanteDevolucion('2026-12-11', '15:30');

		expect(iso).toBe(new Date('2026-12-11T15:30:00').toISOString());
		expect(iso).toMatch(/Z$/);
		// Sin hora, el inicio del día; sin fecha válida, nada que enviar.
		expect(instanteDevolucion('2026-12-11', null)).toBe(
			new Date('2026-12-11T00:00:00').toISOString()
		);
		expect(instanteDevolucion('', '15:30')).toBeNull();
		expect(instanteDevolucion('no-es-fecha', null)).toBeNull();
	});

	it('envía la devolución junto al vínculo de la reserva', async () => {
		const backend = montarBackend([{ nextSince: 1, reservations: [] }]);
		backend.pagos.set('web-1', PAGO);

		const res = await confirmarDevolucionWeb('s-dev', 42, '2026-12-11T20:30:00.000Z');

		expect(res).toEqual({ estado: 'confirmada' });
		expect(backend.acks).toEqual([
			{
				entity: 'RESERVATION',
				entityId: 'web-1',
				desktopRef: 'RES-FB-42',
				returnedAt: '2026-12-11T20:30:00.000Z'
			}
		]);
	});

	it('no aplica a una reserva que no vino de la web', async () => {
		const backend = montarBackend([{ nextSince: 1, reservations: [] }]);

		const res = await confirmarDevolucionWeb('s-dev', 42, '2026-12-11T20:30:00.000Z');

		expect(res).toEqual({ estado: 'no-aplica' });
		expect(backend.acks).toHaveLength(0);
	});

	it('un 409 devuelve el codigo DEVOLUCION_INMUTABLE y no reintenta', async () => {
		const backend = montarBackend([{ nextSince: 1, reservations: [] }], {
			ackFallos: 99,
			ackStatus: 409,
			ackMotivo: 'La reserva ya tiene otra devolución registrada.',
			ackCodigo: 'DEVOLUCION_INMUTABLE'
		});
		backend.pagos.set('web-1', PAGO);

		const res = await confirmarDevolucionWeb('s-dev', 42, '2026-12-11T20:30:00.000Z');

		expect(res).toEqual({
			estado: 'rechazada',
			mensaje: 'La reserva ya tiene otra devolución registrada.',
			codigo: 'DEVOLUCION_INMUTABLE'
		});
		// La devolución es definitiva en la web: reintentar daría el mismo 409.
		expect(backend.acks).toHaveLength(1);
		expect(backend.acksPendientes).toHaveLength(0);
	});

	it('un 400 DEVOLUCION_EN_FUTURO se corta al primer intento', async () => {
		const backend = montarBackend([{ nextSince: 1, reservations: [] }], {
			ackFallos: 99,
			ackStatus: 400,
			ackMotivo: '`returnedAt` está en el futuro.',
			ackCodigo: 'DEVOLUCION_EN_FUTURO'
		});
		backend.pagos.set('web-1', PAGO);

		const res = await confirmarDevolucionWeb('s-dev', 42, '2030-01-01T00:00:00.000Z');

		expect(res).toMatchObject({ estado: 'rechazada', codigo: 'DEVOLUCION_EN_FUTURO' });
		expect(backend.acks).toHaveLength(1);
		expect(backend.acksPendientes).toHaveLength(0);
	});

	it('encuentra el vínculo por reserva aunque el listado de pagos no lo incluya', async () => {
		const backend = montarBackend([{ nextSince: 1, reservations: [] }]);
		backend.pagos.set('web-1', PAGO);
		// El listado tiene tope de 1000 filas: aquí no trae nada y la devolución
		// debe encontrar el pago con la búsqueda directa por ID_RESERVA.
		tauri.register('sync_web_listar_pagos', () => []);

		const res = await confirmarDevolucionWeb('s-dev', 42, '2026-12-11T20:30:00.000Z');

		expect(res).toEqual({ estado: 'confirmada' });
		expect(backend.acks).toEqual([
			{
				entity: 'RESERVATION',
				entityId: 'web-1',
				desktopRef: 'RES-FB-42',
				returnedAt: '2026-12-11T20:30:00.000Z'
			}
		]);
	});
});

describe('documentos digitalizados de una reserva web', () => {
	it('pide la configuración con el sessionId y descarga los documentos', async () => {
		const backend = montarBackend([{ nextSince: 1, reservations: [] }]);

		const res = await syncWebApi.obtenerDocumentosReserva('WEB-ABC123', 's-docs');

		expect(res).toMatchObject({
			ok: true,
			code: 'WEB-ABC123',
			docPhotoUrl: 'https://docs.test/doc.jpg',
			licensePhotoUrl: 'https://docs.test/lic.jpg',
			signatureDataUrl: 'https://docs.test/firma.png'
		});
		expect(backend.configSessions).toContain('s-docs');
		expect(backend.fetch).toHaveBeenCalledWith(
			expect.stringContaining('?code=WEB-ABC123'),
			expect.anything()
		);
	});
});
