// src/lib/api/syncWebPoller.test.ts — Tests del poller del feed Web → ERP
//
// Un solo ciclo a la vez (si se solapan, dos importaciones pueden duplicar
// clientes), nada mientras la ventana está oculta, nada fuera del horario de
// atención (04:30–21:30) y `enCurso` se libera también cuando el ciclo falla: si
// no, un error dejaría el poller muerto para siempre.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncCicloResult } from './syncWeb';
import { syncWebApi } from './syncWeb';
import {
	HORA_APERTURA_POLLER,
	HORA_CIERRE_POLLER,
	INTERVALO_POLLER_MS,
	detenerPollerSyncWeb,
	ejecutarCicloSyncWeb,
	enVentanaPoller,
	iniciarPollerSyncWeb,
	msHastaSiguienteDisparo,
	pollerSyncWebActivo
} from './syncWebPoller';

const ARRANQUE_MS = 2_000;

function ciclo(parcial: Partial<SyncCicloResult> = {}): SyncCicloResult {
	return {
		ok: true,
		importadas: 0,
		actualizadas: 0,
		canceladas: 0,
		requierenRevision: 0,
		revisadas: 0,
		cursor: 0,
		errores: [],
		...parcial
	};
}

/** Promesa que el test resuelve a mano, para observar el ciclo en vuelo. */
function diferido(): { promesa: Promise<SyncCicloResult>; resolver: (r: SyncCicloResult) => void } {
	let resolver!: (resultado: SyncCicloResult) => void;
	const promesa = new Promise<SyncCicloResult>((resolve) => {
		resolver = resolve;
	});
	return { promesa, resolver };
}

function espiarCiclo() {
	return vi.spyOn(syncWebApi, 'sincronizarEventos');
}

beforeEach(() => {
	detenerPollerSyncWeb();
});

afterEach(() => {
	detenerPollerSyncWeb();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('ejecutarCicloSyncWeb', () => {
	it('reutiliza el ciclo en vuelo en vez de solapar dos importaciones', async () => {
		const enVuelo = diferido();
		const siguiente = diferido();
		const espia = espiarCiclo()
			.mockReturnValueOnce(enVuelo.promesa)
			.mockReturnValueOnce(siguiente.promesa);

		const primero = ejecutarCicloSyncWeb('s-1');
		const segundo = ejecutarCicloSyncWeb('s-1');

		expect(espia).toHaveBeenCalledTimes(1);
		expect(segundo).toBe(primero);
		// Otro disparador (u otra sesión) tampoco solapa el ciclo en vuelo.
		expect(ejecutarCicloSyncWeb('s-2')).toBe(primero);

		enVuelo.resolver(ciclo({ cursor: 5 }));
		await expect(primero).resolves.toMatchObject({ ok: true, cursor: 5 });

		// Liberado el ciclo, el siguiente tick vuelve a consultar el feed.
		const tercero = ejecutarCicloSyncWeb('s-1');

		expect(espia).toHaveBeenCalledTimes(2);
		expect(tercero).not.toBe(primero);

		siguiente.resolver(ciclo({ cursor: 6 }));
		await expect(tercero).resolves.toMatchObject({ ok: true, cursor: 6 });
	});

	it('libera `enCurso` cuando el ciclo falla', async () => {
		const espia = espiarCiclo().mockRejectedValueOnce(new Error('sin red'));

		const fallido = await ejecutarCicloSyncWeb('s-1');

		expect(fallido.ok).toBe(false);
		expect(fallido.errores[0]).toContain('sin red');

		// Sin liberar `enCurso`, este segundo ciclo devolvería el resultado de la
		// promesa muerta y el feed no se recuperaría al volver la red.
		espia.mockResolvedValueOnce(ciclo({ cursor: 9 }));
		const recuperado = await ejecutarCicloSyncWeb('s-1');

		expect(espia).toHaveBeenCalledTimes(2);
		expect(recuperado).toMatchObject({ ok: true, cursor: 9 });
	});
});

describe('ventana horaria', () => {
	it('abre a las 04:30 y cierra a las 21:30 (hora local)', () => {
		expect(HORA_APERTURA_POLLER).toEqual({ hora: 4, minuto: 30 });
		expect(HORA_CIERRE_POLLER).toEqual({ hora: 21, minuto: 30 });

		expect(enVentanaPoller(new Date('2026-12-06T04:29:59'))).toBe(false);
		expect(enVentanaPoller(new Date('2026-12-06T04:30:00'))).toBe(true);
		expect(enVentanaPoller(new Date('2026-12-06T13:00:00'))).toBe(true);
		expect(enVentanaPoller(new Date('2026-12-06T21:29:59'))).toBe(true);
		expect(enVentanaPoller(new Date('2026-12-06T21:30:00'))).toBe(false);
		expect(enVentanaPoller(new Date('2026-12-07T03:59:00'))).toBe(false);
	});

	it('fuera de la ventana espera a la apertura, no al intervalo', () => {
		expect(msHastaSiguienteDisparo(new Date('2026-12-06T13:00:00'))).toBe(INTERVALO_POLLER_MS);

		// 22:00 → 04:30 del día siguiente: 6 h 30 min.
		expect(msHastaSiguienteDisparo(new Date('2026-12-06T22:00:00'))).toBe(6.5 * 60 * 60_000);
		// 03:00 → 04:30 del mismo día: 1 h 30 min.
		expect(msHastaSiguienteDisparo(new Date('2026-12-07T03:00:00'))).toBe(1.5 * 60 * 60_000);
	});
});

describe('iniciarPollerSyncWeb', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		// Mediodía: dentro de la ventana, para que el horario no altere estos tests.
		vi.setSystemTime(new Date(2026, 11, 6, 13, 0, 0));
	});

	it('no consulta el feed en un tick con la ventana oculta', async () => {
		const espia = espiarCiclo().mockResolvedValue(ciclo());
		vi.stubGlobal('document', { hidden: true });

		iniciarPollerSyncWeb(() => 's-1');
		// Arranque (2 s) y dos intervalos con el mostrador en segundo plano.
		await vi.advanceTimersByTimeAsync(INTERVALO_POLLER_MS * 2);

		expect(espia).not.toHaveBeenCalled();

		// Al volver a primer plano, el siguiente tick sí sincroniza.
		(globalThis.document as { hidden: boolean }).hidden = false;
		await vi.advanceTimersByTimeAsync(INTERVALO_POLLER_MS);

		expect(espia).toHaveBeenCalledTimes(1);
		expect(espia).toHaveBeenCalledWith('s-1');
	});

	it('no consulta sin sesión', async () => {
		const espia = espiarCiclo().mockResolvedValue(ciclo());

		iniciarPollerSyncWeb(() => null);
		await vi.advanceTimersByTimeAsync(INTERVALO_POLLER_MS * 2);

		expect(pollerSyncWebActivo()).toBe(true);
		expect(espia).not.toHaveBeenCalled();
	});

	it('no consulta de noche y reanuda a las 04:30', async () => {
		const espia = espiarCiclo().mockResolvedValue(ciclo());
		vi.setSystemTime(new Date(2026, 11, 6, 22, 0, 0));

		iniciarPollerSyncWeb(() => 's-1');
		// Arranque (2 s) y dos horas de espera: todo cae fuera de la ventana.
		await vi.advanceTimersByTimeAsync(2_000);
		await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);

		expect(espia).not.toHaveBeenCalled();

		// 22:00 + 6 h 30 min = 04:30 del día siguiente: primer ciclo del día.
		await vi.advanceTimersByTimeAsync(4.5 * 60 * 60_000);

		expect(espia).toHaveBeenCalledTimes(1);
		expect(espia).toHaveBeenCalledWith('s-1');

		// Y a partir de ahí vuelve al intervalo normal.
		await vi.advanceTimersByTimeAsync(INTERVALO_POLLER_MS);
		expect(espia).toHaveBeenCalledTimes(2);
	});

	it('dos arranques dejan un solo temporizador', async () => {
		const espia = espiarCiclo().mockResolvedValue(ciclo());

		iniciarPollerSyncWeb(() => 's-1');
		iniciarPollerSyncWeb(() => 's-1');

		// Un ciclo de arranque (2 s)…
		await vi.advanceTimersByTimeAsync(ARRANQUE_MS);
		expect(espia).toHaveBeenCalledTimes(1);

		// …y otro por intervalo, no dos por cada temporizador duplicado.
		await vi.advanceTimersByTimeAsync(INTERVALO_POLLER_MS);
		expect(espia).toHaveBeenCalledTimes(2);

		detenerPollerSyncWeb();
		expect(pollerSyncWebActivo()).toBe(false);
	});
});
