// syncWebPoller.ts — Poller del feed incremental Web → ERP
//
// El mostrador está detrás de NAT: la web no puede empujarle eventos, así que
// el ERP pregunta periódicamente `GET /api/sync/events?since=<cursor>`. El
// cursor vive en Firebird (`WEB_SYNC_CURSOR`), de modo que reiniciar la app no
// vuelve a importar lo ya aplicado.
//
// Un solo ciclo a la vez: si un tick llega mientras el anterior sigue en vuelo
// (red lenta, lote grande), se reutiliza esa misma promesa en vez de solapar
// importaciones que podrían duplicar clientes.
//
// Ventana horaria: fuera de 04:30–21:30 (hora local del mostrador) no se
// consulta el feed y el temporizador se reprograma para las 04:30. Esas horas
// no aportan nada —el mostrador está cerrado— y cada ciclo despierta Neon, que
// se autosuspende a los 5 min de inactividad.
import { syncWebApi, type SyncCicloResult } from './syncWeb';

/**
 * Intervalo del poller dentro de la ventana: 15 min.
 *
 * Cada ciclo despierta la base de Neon, que se autosuspende a los 5 min de
 * inactividad; con 30 s la mantenía despierta todo el día y se comía las
 * CU-horas del plan. Con 15 min queda hueco de sobra para que duerma entre
 * ciclos, y el botón «Sincronizar ahora» sigue lanzando un ciclo a demanda.
 */
export const INTERVALO_POLLER_MS = 15 * 60_000;

/** Hora local a la que el poller vuelve a consultar el feed. */
export const HORA_APERTURA_POLLER = { hora: 4, minuto: 30 } as const;

/** Hora local a la que el poller deja de consultar el feed (exclusiva). */
export const HORA_CIERRE_POLLER = { hora: 21, minuto: 30 } as const;

/** Minutos desde medianoche de una hora local expresada como { hora, minuto }. */
function minutosDelDia(hora: number, minuto: number): number {
	return hora * 60 + minuto;
}

/**
 * ¿Está `ahora` dentro de la ventana en la que el poller trabaja?
 *
 * Se evalúa en hora local de la máquina del mostrador: la ventana es de
 * negocio (el local está abierto), no de servidor. El cierre es exclusivo, de
 * modo que a las 21:30 ya no se sincroniza.
 */
export function enVentanaPoller(ahora: Date = new Date()): boolean {
	const minutoActual = minutosDelDia(ahora.getHours(), ahora.getMinutes());
	const apertura = minutosDelDia(HORA_APERTURA_POLLER.hora, HORA_APERTURA_POLLER.minuto);
	const cierre = minutosDelDia(HORA_CIERRE_POLLER.hora, HORA_CIERRE_POLLER.minuto);
	return minutoActual >= apertura && minutoActual < cierre;
}

/** Milisegundos que faltan para la próxima apertura (hoy o mañana). */
function msHastaApertura(ahora: Date): number {
	const apertura = new Date(ahora);
	apertura.setHours(HORA_APERTURA_POLLER.hora, HORA_APERTURA_POLLER.minuto, 0, 0);
	if (apertura.getTime() <= ahora.getTime()) apertura.setDate(apertura.getDate() + 1);
	return apertura.getTime() - ahora.getTime();
}

/**
 * Espera hasta el siguiente tick: el intervalo normal dentro de la ventana y,
 * fuera de ella, el tiempo que falta para las 04:30.
 */
export function msHastaSiguienteDisparo(ahora: Date = new Date()): number {
	return enVentanaPoller(ahora) ? INTERVALO_POLLER_MS : msHastaApertura(ahora);
}

type Oyente = (resultado: SyncCicloResult) => void;

let timer: ReturnType<typeof setTimeout> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let activo = false;
let obtenerSesionActual: (() => string | null) | null = null;
let enCurso: Promise<SyncCicloResult> | null = null;
const oyentes = new Set<Oyente>();

/**
 * Suscribe a los resultados de cada ciclo (el poller incluido). Devuelve la
 * función para darse de baja. Las excepciones de un oyente no rompen el ciclo.
 */
export function suscribirCicloSyncWeb(oyente: Oyente): () => void {
	oyentes.add(oyente);
	return () => oyentes.delete(oyente);
}

function notificar(resultado: SyncCicloResult): void {
	for (const oyente of oyentes) {
		try {
			oyente(resultado);
		} catch (e) {
			console.warn('Un oyente del ciclo de sincronización falló:', e);
		}
	}
}

/** El resultado de un ciclo roto: nunca se propaga la excepción al poller. */
function cicloFallido(e: unknown): SyncCicloResult {
	return {
		ok: false,
		importadas: 0,
		actualizadas: 0,
		canceladas: 0,
		requierenRevision: 0,
		revisadas: 0,
		cursor: 0,
		errores: [(e as Error).message]
	};
}

/**
 * Ejecuta un ciclo completo (feed + cursor). Nunca lanza: un fallo se devuelve
 * con `ok: false` y se notifica igual que un ciclo correcto.
 *
 * `enCurso` se libera en el `finally`, tanto si el ciclo termina bien como si
 * falla (incluido un fallo síncrono del propio `sincronizarEventos`), de modo
 * que un error no deja el poller sin volver a intentarlo nunca.
 *
 * Si se pide un ciclo mientras otro está en vuelo se devuelve ese mismo aunque
 * la sesión sea distinta: Firebird y el feed son los mismos, y solapar dos
 * importaciones es lo que duplica clientes.
 */
export function ejecutarCicloSyncWeb(sessionId: string): Promise<SyncCicloResult> {
	if (enCurso) return enCurso;
	enCurso = ejecutarYNotificar(sessionId);
	return enCurso;
}

async function ejecutarYNotificar(sessionId: string): Promise<SyncCicloResult> {
	try {
		const resultado = await syncWebApi.sincronizarEventos(sessionId);
		notificar(resultado);
		return resultado;
	} catch (e) {
		const fallo = cicloFallido(e);
		notificar(fallo);
		return fallo;
	} finally {
		enCurso = null;
	}
}

/** ¿Está el poller corriendo? */
export function pollerSyncWebActivo(): boolean {
	return activo;
}

/**
 * Un tick del poller: se omite fuera de la ventana horaria, con la ventana
 * oculta o sin sesión. Después de cada tick se reprograma el siguiente.
 */
function tick(): void {
	if (!activo) return;
	if (!enVentanaPoller()) return;
	if (typeof document !== 'undefined' && document.hidden) return;
	const sessionId = obtenerSesionActual?.() ?? null;
	if (!sessionId) return;
	void ejecutarCicloSyncWeb(sessionId);
}

/** Programa el siguiente tick con la espera que toque (intervalo o apertura). */
function programarSiguiente(): void {
	if (!activo) return;
	if (timer !== null) clearTimeout(timer);
	timer = setTimeout(() => {
		timer = null;
		if (!activo) return;
		tick();
		programarSiguiente();
	}, msHastaSiguienteDisparo());
}

/**
 * Arranca el poller. Idempotente: si ya estaba activo no hace nada.
 * `obtenerSesion` se evalúa en cada tick, así un logout detiene las llamadas.
 */
export function iniciarPollerSyncWeb(obtenerSesion: () => string | null): void {
	if (activo) return;

	activo = true;
	obtenerSesionActual = obtenerSesion;

	// Primer ciclo poco después del arranque de sesión, sin esperar el intervalo.
	startupTimer = setTimeout(() => {
		startupTimer = null;
		tick();
		programarSiguiente();
	}, 2_000);
}

/** Detiene el poller (se conserva el cursor en Firebird). */
export function detenerPollerSyncWeb(): void {
	activo = false;
	obtenerSesionActual = null;
	if (startupTimer !== null) {
		clearTimeout(startupTimer);
		startupTimer = null;
	}
	if (timer !== null) {
		clearTimeout(timer);
		timer = null;
	}
}
