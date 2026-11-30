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
	iniciarPollerSyncWeb
} from './syncWebPoller';

function ciclo(parcial: Partial<SyncCicloResult> = {}): SyncCicloResult {
	return {
		ok: true,
		importadas: 0,
		actualizadas: 0,
		revisadas: 0,
		cursor: 0,
		errores: [],
		...parcial
	};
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
		const pendientes: Array<(resultado: SyncCicloResult) => void> = [];
		const espia = vi.spyOn(syncWebApi, 'sincronizarEventos').mockImplementation(
			() =>
				new Promise<SyncCicloResult>((resolve) => {
					pendientes.push(resolve);
				})
		);

		const primero = ejecutarCicloSyncWeb('s-1');
		const segundo = ejecutarCicloSyncWeb('s-1');

		expect(espia).toHaveBeenCalledTimes(1);
		expect(segundo).toBe(primero);

		pendientes[0](ciclo({ cursor: 5 }));
		await expect(primero).resolves.toMatchObject({ ok: true, cursor: 5 });

		// Liberado el ciclo, el siguiente tick vuelve a consultar el feed.
		const tercero = ejecutarCicloSyncWeb('s-1');

		expect(espia).toHaveBeenCalledTimes(2);
		expect(tercero).not.toBe(primero);
		pendientes[1](ciclo({ cursor: 6 }));
		await expect(tercero).resolves.toMatchObject({ ok: true, cursor: 6 });
	});

	it('libera `enCurso` cuando el ciclo falla', async () => {
		const espia = vi
			.spyOn(syncWebApi, 'sincronizarEventos')
			.mockRejectedValueOnce(new Error('sin red'));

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
	it('no consulta el feed en un tick con la ventana oculta', async () => {
		vi.useFakeTimers();
		const espia = vi.spyOn(syncWebApi, 'sincronizarEventos').mockResolvedValue(ciclo());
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

	it('no arranca dos pollers ni consulta sin sesión', async () => {
		vi.useFakeTimers();
		const espia = vi.spyOn(syncWebApi, 'sincronizarEventos').mockResolvedValue(ciclo());

		iniciarPollerSyncWeb(() => null);
		iniciarPollerSyncWeb(() => null);
		await vi.advanceTimersByTimeAsync(INTERVALO_POLLER_MS * 2);

		expect(espia).not.toHaveBeenCalled();

		detenerPollerSyncWeb();

		iniciarPollerSyncWeb(() => 's-1');
		iniciarPollerSyncWeb(() => 's-1');

		// Dos arranques = un solo temporizador: un ciclo de arranque (2 s)…
		await vi.advanceTimersByTimeAsync(2_000);
		expect(espia).toHaveBeenCalledTimes(1);

		// …y otro por intervalo, no dos por cada temporizador duplicado.
		await vi.advanceTimersByTimeAsync(INTERVALO_POLLER_MS);
		expect(espia).toHaveBeenCalledTimes(2);
	});
});
