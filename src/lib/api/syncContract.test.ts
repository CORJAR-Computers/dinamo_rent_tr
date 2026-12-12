import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import contrato from './contrato-sync.json';
import { CONTRATO_SYNC, ENTIDAD_RESERVATION } from './syncContract';
import { cuerpoDelAck } from './syncWeb';

/**
 * Trinquete del contrato de `POST /api/sync`.
 *
 * La fuente de verdad es la web (`src/lib/server/syncContract.ts`), que publica
 * `docs/contrato-sync.json`; el ERP trae esa copia a `contrato-sync.json`. Aquí
 * se comprueba que el código del ERP usa lo declarado y, cuando el checkout de
 * la web está al lado (o se apunta con `WEB_CONTRATO_SYNC`), que las dos copias
 * son idénticas. Sin la web a mano el contraste se salta: no se puede verificar
 * la deriva entre repositorios sin el otro repositorio.
 */

const RUTA_WEB =
	process.env.WEB_CONTRATO_SYNC ??
	path.join('..', 'Proyectos', 'Dinamo_Rent_a_Car WEB', 'docs', 'contrato-sync.json');

describe('contrato de /api/sync — copia del ERP', () => {
	it('declara la entidad que el ERP envía en el ACK', () => {
		expect([...CONTRATO_SYNC.entidades]).toContain(ENTIDAD_RESERVATION);
	});

	it('el cuerpo del ACK usa solo campos declarados en el contrato', () => {
		const cuerpo = cuerpoDelAck({ id: 'web-1' }, 42, 7);

		expect(Object.keys(cuerpo).sort()).toEqual([
			'desktopCustomerId',
			'desktopRef',
			'entity',
			'entityId'
		]);
		for (const campo of Object.keys(cuerpo)) {
			expect(CONTRATO_SYNC.peticion).toHaveProperty(campo);
		}
	});

	it('el ACK sin cliente del mostrador omite `desktopCustomerId`', () => {
		expect(cuerpoDelAck({ id: 'web-1' }, 42)).not.toHaveProperty('desktopCustomerId');
	});

	it('las claves de error de los 409 incluyen `error`, el único campo que el ERP lee', () => {
		expect(CONTRATO_SYNC.respuestas['409'].RESERVATION).toContain('error');
		expect(CONTRATO_SYNC.respuestas['409'].CUSTOMER).toContain('error');
	});

	it('el ACK de la devolución añade `returnedAt`, declarado en la petición', () => {
		const cuerpo = cuerpoDelAck({ id: 'web-1' }, 42, 7, '2026-12-11T20:30:00.000Z');

		expect(cuerpo.returnedAt).toBe('2026-12-11T20:30:00.000Z');
		expect(CONTRATO_SYNC.peticion).toHaveProperty('returnedAt');
		// Las claves del cuerpo siguen siendo solo las declaradas.
		expect(Object.keys(cuerpo).sort()).toEqual([
			'desktopCustomerId',
			'desktopRef',
			'entity',
			'entityId',
			'returnedAt'
		]);
	});

	it('los errores de la devolución declaran `codigo`', () => {
		// Es lo único que distingue un rechazo definitivo de la devolución de un
		// error genérico: sin él, 400 y 409 solo dicen «error».
		expect(CONTRATO_SYNC.respuestas['400_DEVOLUCION']).toContain('codigo');
		expect(CONTRATO_SYNC.respuestas['409'].RESERVATION_DEVOLUCION).toContain('codigo');
	});

	it.skipIf(!existsSync(RUTA_WEB))('la copia del ERP es idéntica a la de la web', () => {
		const web = JSON.parse(readFileSync(RUTA_WEB, 'utf8'));

		expect(contrato).toEqual(web);
	});
});
