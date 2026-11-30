// src/lib/api/syncWebPoller.test.ts — Tests del poller del feed Web → ERP
//
// Un solo ciclo a la vez (si se solapan, dos importaciones pueden duplicar
// clientes), nada mientras la ventana está oculta y `enCurso` se libera también
// cuando el ciclo falla: si no, un error dejaría el poller muerto para siempre.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncCicloResult } from './syncWeb';
import { syncWebApi } from './syncWeb';
import {
	INTERVALO_POLLER_MS,
	detenerPollerSyncWeb,
	ejecutarCicloSyncWeb,
	iniciarPollerSyncWeb,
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

describe('iniciarPollerSyncWeb', () => {
	beforeEach(() => {
		vi.useFakeTimers();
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
