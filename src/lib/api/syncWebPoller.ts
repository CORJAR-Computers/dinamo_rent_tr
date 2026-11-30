// syncWebPoller.ts — Poller del feed incremental Web → ERP (cada 30 s)
//
// El mostrador está detrás de NAT: la web no puede empujarle eventos, así que
// el ERP pregunta periódicamente `GET /api/sync/events?since=<cursor>`. El
// cursor vive en Firebird (`WEB_SYNC_CURSOR`), de modo que reiniciar la app no
// vuelve a importar lo ya aplicado.
//
// Un solo ciclo a la vez: si un tick llega mientras el anterior sigue en vuelo
// (red lenta, lote grande), se reutiliza esa misma promesa en vez de solapar
// importaciones que podrían duplicar clientes.
import { syncWebApi, type SyncCicloResult } from './syncWeb';

/** Intervalo del poller: 30 s (plan de integración, Fase B). */
export const INTERVALO_POLLER_MS = 30_000;

type Oyente = (resultado: SyncCicloResult) => void;

let timer: ReturnType<typeof setInterval> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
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
	return timer !== null;
}

/**
 * Arranca el poller. Idempotente: si ya estaba activo no hace nada.
 * `obtenerSesion` se evalúa en cada tick, así un logout detiene las llamadas.
 */
export function iniciarPollerSyncWeb(obtenerSesion: () => string | null): void {
	if (timer !== null) return;

	const tick = (): void => {
		if (typeof document !== 'undefined' && document.hidden) return;
		const sessionId = obtenerSesion();
		if (!sessionId) return;
		void ejecutarCicloSyncWeb(sessionId);
	};

	timer = setInterval(tick, INTERVALO_POLLER_MS);
	// Primer ciclo poco después del arranque de sesión, sin esperar 30 s.
	startupTimer = setTimeout(() => {
		startupTimer = null;
		tick();
	}, 2_000);
}

/** Detiene el poller (se conserva el cursor en Firebird). */
export function detenerPollerSyncWeb(): void {
	if (startupTimer !== null) {
		clearTimeout(startupTimer);
		startupTimer = null;
	}
	if (timer !== null) {
		clearInterval(timer);
		timer = null;
	}
}
