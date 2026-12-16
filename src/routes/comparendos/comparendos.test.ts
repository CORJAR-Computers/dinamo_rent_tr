// src/routes/comparendos/comparendos.test.ts — Tests de la página de Comparendos
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import { tauri } from '../../test/tauri';
import { session } from '#lib/stores/session.svelte.ts';
import type {
	Comparendo,
	ComparendoDatos,
	Auto,
	BusinessLists,
	InfoAgenteSimit
} from '#lib/api.ts';
import ComparendosPage from './+page.svelte';

function comparendo(overrides: Partial<Comparendo> = {}): Comparendo {
	return {
		id: 1,
		placa: 'ABC123',
		vehiculo: 'Toyota Corolla',
		fechaInfraccion: '2026-08-01',
		horaInfraccion: '14:30',
		monto: '580000.00',
		numeroComparendo: null,
		idRenta: null,
		idCliente: null,
		estado: 'Pendiente',
		observaciones: 'Exceso de velocidad',
		createdAt: null,
		updatedAt: null,
		origen: 'Manual',
		ultimoVistoSimit: null,
		responsable: null,
		...overrides
	};
}

function infoAgente(overrides: Partial<InfoAgenteSimit> = {}): InfoAgenteSimit {
	return {
		habilitado: true,
		intervalHours: 2,
		startDelayMinutes: 10,
		ejecutando: false,
		ultimaSincronizacion: null,
		proximaSincronizacion: '2026-08-10T18:45:00-05:00',
		ultimoResultado: null,
		ultimoError: null,
		...overrides
	};
}

function auto(placa: string, marca = 'Toyota', modelo = 'Corolla'): Auto {
	return {
		placa,
		marca,
		modelo,
		version: null,
		color: null,
		tipo: 'Automóvil',
		cilindraje: null,
		transmision: null,
		combustible: null,
		noMotor: null,
		noChasis: null,
		propietario: null,
		estado: 'Disponible',
		costoFijoMensual: '1500000',
		kilometraje: 0,
		ubicacion: null,
		tipoAdquisicion: null,
		proximoAceite: null,
		proximoFrenos: null,
		vencimientoSoat: null,
		vencimientoTecnico: null,
		vencimientoExtintor: null,
		vencimientoBateria: null,
		observaciones: null,
		fechaIngreso: '2026-01-10',
		createdAt: null
	};
}

const LISTS: BusinessLists = {
	tiposAuto: [],
	tiposTransmision: [],
	tiposCombustible: [],
	estadosAuto: [],
	tiposAdquisicion: [],
	tiposDoc: [],
	estadosCliente: [],
	estadosReserva: [],
	tiposGasto: [],
	nivelTanque: [],
	tiposMantenimiento: [],
	rolesConInformes: [],
	rolesConUsuarios: [],
	rolesConEliminar: ['Administrador', 'Supervisor'],
	rolesDisponibles: [],
	impuestoPorcentaje: 19
};

function setSesion(rol = 'Administrador') {
	session.setSession({
		success: true,
		sessionId: 'tok-test',
		username: 'admin',
		nombre: 'Administrador',
		rol,
		debeCambiarPassword: false
	});
}

beforeEach(() => {
	session.clear();
	setSesion();
	tauri.register('get_business_lists', () => LISTS);
	tauri.register('listar_autos', () => [auto('ABC123'), auto('XYZ987', 'Mazda', 'CX-5')]);
});

describe('página de Comparendos', () => {
	it('lista los comparendos con su estado', async () => {
		tauri.register('listar_comparendos', () => [
			comparendo(),
			comparendo({
				id: 2,
				placa: 'XYZ987',
				monto: '320000.00',
				estado: 'Pagado',
				observaciones: 'Foto-detección'
			})
		]);

		render(ComparendosPage);

		expect(await screen.findByText('Exceso de velocidad')).toBeInTheDocument();
		expect(screen.getByText('Foto-detección')).toBeInTheDocument();
		expect(screen.getAllByText((c) => c.includes('580.000')).length).toBeGreaterThan(0);
		expect(screen.getAllByText((c) => c.includes('320.000')).length).toBeGreaterThan(0);
		expect(screen.getAllByText('Pendiente').length).toBeGreaterThan(0);
		expect(screen.getAllByText('Pagado').length).toBeGreaterThan(0);
		expect(screen.getByText(/2 comparendos/)).toBeInTheDocument();
	});

	it('muestra quién tenía el vehículo el día de la multa (cruce con rentas)', async () => {
		tauri.register('listar_comparendos', () => [
			comparendo({
				responsable: {
					idRenta: 7,
					nombreCliente: 'Ana Martínez',
					noContrato: 42,
					anioContrato: 2026,
					fechaRecogida: '2026-07-01',
					fechaRetorno: '2026-07-10',
					estadoRenta: 'Cerrada'
				}
			}),
			comparendo({ id: 2, placa: 'XYZ987', responsable: null })
		]);

		render(ComparendosPage);

		expect(await screen.findByText('Ana Martínez')).toBeInTheDocument();
		expect(screen.getByText(/2026-042 ·/)).toBeInTheDocument();
		expect(screen.getByText('Quién lo tenía')).toBeInTheDocument();
	});

	it('marca el origen SIMIT/Manual y resalta los nuevos de la última sincronización', async () => {
		tauri.register('listar_comparendos', () => [
			comparendo({ id: 1, origen: 'SIMIT', ultimoVistoSimit: '2026-08-17 10:30:00' }),
			comparendo({ id: 2, placa: 'XYZ987', origen: 'Manual', ultimoVistoSimit: null })
		]);
		tauri.register('simit_sync_status', () =>
			infoAgente({
				ultimoResultado: {
					sincronizadoEn: '2026-08-17T10:30:00-05:00',
					placasConsultadas: 2,
					placasConError: 0,
					encontrados: 2,
					insertados: 1,
					duplicados: 1,
					totalPendiente: '900000.00',
					registros: [
						{
							numero: 'TEST-250010000000999',
							placa: 'ABC123',
							fechaInfraccion: '2026-08-01',
							horaInfraccion: '14:30',
							monto: '580000.00',
							estado: 'Pendiente',
							organismo: 'Policía de Tránsito',
							codigoInfraccion: 'C24',
							descripcion: 'Exceso de velocidad',
							esComparendo: true,
							nuevo: true,
							id: 1
						}
					],
					errores: [],
					reporteHtml: null,
					metricas: {
						tiempoTotalMs: 1200,
						tiempoPromedioPlacaMs: 600,
						tiempoCaptchaMs: 400,
						tiempoConsultaMs: 700,
						totalReintentos: 0,
						circuitBreakerState: 'Closed',
						placasExitosas: 2,
						placasTimeout: 0,
						placasErrorRed: 0
					}
				}
			})
		);

		render(ComparendosPage);

		// Badges de origen: el importado por SIMIT y el manual
		expect(await screen.findByText('SIMIT')).toBeInTheDocument();
		expect(screen.getByText('Manual')).toBeInTheDocument();
		// El comparendo insertado en la última sincronización se resalta en la tabla
		// (el estado del agente llega async → esperar al badge)
		expect(await screen.findByText('🆕 Nuevo')).toBeInTheDocument();
		// El manual (id 2) no lleva el badge de nuevo
		expect(screen.getAllByText('🆕 Nuevo')).toHaveLength(1);
	});

	it('filtra las no confirmadas por SIMIT al marcar el checkbox', async () => {
		const listar = vi.fn((_args: { sessionId: string; noConfirmados: boolean | null }) => [
			comparendo({ id: 1, origen: 'SIMIT', ultimoVistoSimit: null })
		]);
		tauri.register('listar_comparendos', listar);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		await fireEvent.click(screen.getByLabelText(/No confirmadas por SIMIT/));

		// El filtro se envía al backend y el umbral aparece en el label
		await waitFor(() => {
			const args = listar.mock.calls.at(-1)?.[0] as {
				sessionId: string;
				noConfirmados: boolean | null;
			};
			expect(args.noConfirmados).toBe(true);
		});
		expect(screen.getByText(/≥3 días/)).toBeInTheDocument();
	});

	it('filtra solo los nuevos de la última sincronización al marcar el checkbox', async () => {
		tauri.register('listar_comparendos', () => [
			comparendo({ id: 1, origen: 'SIMIT', ultimoVistoSimit: null }),
			comparendo({ id: 2, placa: 'XYZ987', origen: 'Manual', observaciones: 'Foto-detección' })
		]);
		tauri.register('simit_sync_status', () =>
			infoAgente({
				ultimoResultado: {
					sincronizadoEn: '2026-08-17T10:30:00-05:00',
					placasConsultadas: 2,
					placasConError: 0,
					encontrados: 2,
					insertados: 1,
					duplicados: 1,
					totalPendiente: '900000.00',
					registros: [
						{
							numero: 'TEST-250010000000999',
							placa: 'ABC123',
							fechaInfraccion: '2026-08-01',
							horaInfraccion: '14:30',
							monto: '580000.00',
							estado: 'Pendiente',
							organismo: 'Policía de Tránsito',
							codigoInfraccion: 'C24',
							descripcion: 'Exceso de velocidad',
							esComparendo: true,
							nuevo: true,
							id: 1
						}
					],
					errores: [],
					reporteHtml: null,
					metricas: {
						tiempoTotalMs: 1200,
						tiempoPromedioPlacaMs: 600,
						tiempoCaptchaMs: 400,
						tiempoConsultaMs: 700,
						totalReintentos: 0,
						circuitBreakerState: 'Closed',
						placasExitosas: 2,
						placasTimeout: 0,
						placasErrorRed: 0
					}
				}
			})
		);

		render(ComparendosPage);

		// Antes del filtro: ambas filas visibles
		expect(await screen.findByText('Exceso de velocidad')).toBeInTheDocument();
		expect(screen.getByText('Foto-detección')).toBeInTheDocument();
		expect(screen.getByText(/2 comparendos/)).toBeInTheDocument();

		await fireEvent.click(screen.getByLabelText(/Solo nuevos de la última sincronización/));

		// Solo queda la fila del comparendo insertado en la última corrida
		await waitFor(() => {
			expect(screen.queryByText('Foto-detección')).not.toBeInTheDocument();
		});
		expect(screen.getByText('Exceso de velocidad')).toBeInTheDocument();
		expect(screen.getByText(/1 comparendo/)).toBeInTheDocument();
		// Contador de nuevos visible junto al label del filtro
		expect(screen.getByText('(1)')).toBeInTheDocument();
	});

	it('combina «Solo nuevos» y «No confirmadas» mostrando la intersección', async () => {
		// El backend devuelve solo las no confirmadas cuando el filtro está activo
		const listar = vi.fn((args: { sessionId: string; noConfirmados: boolean | null }) => {
			if (args.noConfirmados) {
				// id 1: no confirmada Y nueva de la última corrida → en la intersección
				// id 3: no confirmada pero NO nueva → queda fuera al marcar «Solo nuevos»
				return [
					comparendo({ id: 1, origen: 'SIMIT', ultimoVistoSimit: null }),
					comparendo({
						id: 3,
						placa: 'LMN456',
						origen: 'SIMIT',
						ultimoVistoSimit: null,
						observaciones: 'Histórica sin confirmar'
					})
				];
			}
			return [
				comparendo({ id: 1, origen: 'SIMIT', ultimoVistoSimit: null }),
				comparendo({
					id: 3,
					placa: 'LMN456',
					origen: 'SIMIT',
					ultimoVistoSimit: null,
					observaciones: 'Histórica sin confirmar'
				}),
				comparendo({ id: 2, placa: 'XYZ987', origen: 'Manual', observaciones: 'Foto-detección' })
			];
		});
		tauri.register('listar_comparendos', listar);
		tauri.register('simit_sync_status', () =>
			infoAgente({
				ultimoResultado: {
					sincronizadoEn: '2026-08-17T10:30:00-05:00',
					placasConsultadas: 2,
					placasConError: 0,
					encontrados: 2,
					insertados: 1,
					duplicados: 1,
					totalPendiente: '900000.00',
					registros: [
						{
							numero: 'TEST-250010000000999',
							placa: 'ABC123',
							fechaInfraccion: '2026-08-01',
							horaInfraccion: '14:30',
							monto: '580000.00',
							estado: 'Pendiente',
							organismo: 'Policía de Tránsito',
							codigoInfraccion: 'C24',
							descripcion: 'Exceso de velocidad',
							esComparendo: true,
							nuevo: true,
							id: 1
						}
					],
					errores: [],
					reporteHtml: null,
					metricas: {
						tiempoTotalMs: 1200,
						tiempoPromedioPlacaMs: 600,
						tiempoCaptchaMs: 400,
						tiempoConsultaMs: 700,
						totalReintentos: 0,
						circuitBreakerState: 'Closed',
						placasExitosas: 2,
						placasTimeout: 0,
						placasErrorRed: 0
					}
				}
			})
		);

		render(ComparendosPage);

		// Sin filtros: las tres filas visibles
		expect(await screen.findByText('Exceso de velocidad')).toBeInTheDocument();
		expect(screen.getByText('Histórica sin confirmar')).toBeInTheDocument();
		expect(screen.getByText('Foto-detección')).toBeInTheDocument();

		// «No confirmadas» → el backend devuelve solo 1 y 3 (sale la manual)
		await fireEvent.click(screen.getByLabelText(/No confirmadas por SIMIT/));
		await waitFor(() => {
			expect(screen.queryByText('Foto-detección')).not.toBeInTheDocument();
		});
		expect(screen.getByText('Histórica sin confirmar')).toBeInTheDocument();

		// + «Solo nuevos» → intersección: solo queda la id 1 (nueva ∧ no confirmada)
		await fireEvent.click(screen.getByLabelText(/Solo nuevos de la última sincronización/));
		await waitFor(() => {
			expect(screen.queryByText('Histórica sin confirmar')).not.toBeInTheDocument();
		});
		expect(screen.getByText('Exceso de velocidad')).toBeInTheDocument();
		expect(screen.getByText(/1 comparendo/)).toBeInTheDocument();
	});

	it('muestra en la notificación imprimible quién tenía el vehículo el día de la multa', async () => {
		tauri.register('listar_comparendos', () => [
			comparendo({
				id: 5,
				responsable: {
					idRenta: 7,
					nombreCliente: 'Ana Martínez',
					noContrato: 42,
					anioContrato: 2026,
					fechaRecogida: '2026-07-01',
					fechaRetorno: '2026-07-10',
					estadoRenta: 'Cerrada'
				}
			})
		]);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		await fireEvent.click(screen.getByTitle('Imprimir notificación'));
		const dialogo = await screen.findByRole('dialog');
		expect(within(dialogo).getByText('Ana Martínez')).toBeInTheDocument();
		expect(within(dialogo).getByText(/2026-042/)).toBeInTheDocument();
		expect(
			within(dialogo).getByText(/Tenía el vehículo el día de la infracción/)
		).toBeInTheDocument();
	});

	it('muestra el estado vacío cuando no hay comparendos', async () => {
		tauri.register('listar_comparendos', () => []);

		render(ComparendosPage);

		expect(await screen.findByText('No hay comparendos')).toBeInTheDocument();
		expect(screen.getByText(/0 comparendos/)).toBeInTheDocument();
	});

	it('registra un comparendo desde el modal', async () => {
		tauri.register('listar_comparendos', () => []);
		const crear = vi.fn((_args: { sessionId: string; datos: ComparendoDatos }) =>
			comparendo({ id: 9 })
		);
		tauri.register('crear_comparendo', crear);

		render(ComparendosPage);
		await screen.findByText('No hay comparendos');

		await fireEvent.click(screen.getByRole('button', { name: 'Registrar Comparendo' }));
		const dialogo = await screen.findByRole('dialog');
		expect(dialogo).toBeInTheDocument();

		// Placa: combobox con búsqueda (escribir placa + Enter selecciona la coincidencia)
		const placaCombo = within(dialogo).getByPlaceholderText('Buscar placa, marca o modelo…');
		await fireEvent.focus(placaCombo);
		await fireEvent.input(placaCombo, { target: { value: 'ABC123' } });
		await fireEvent.keyDown(placaCombo, { key: 'Enter' });
		await fireEvent.input(screen.getByPlaceholderText('Ej: 580000'), {
			target: { value: '580000' }
		});
		await fireEvent.input(screen.getByPlaceholderText('HH:MM'), {
			target: { value: '14:30' }
		});
		await fireEvent.input(
			screen.getByPlaceholderText('Ej: Exceso de velocidad, foto-detección...'),
			{
				target: { value: 'Exceso de velocidad' }
			}
		);

		await fireEvent.click(within(dialogo).getByRole('button', { name: 'Registrar comparendo' }));

		await waitFor(() => expect(crear).toHaveBeenCalledTimes(1));
		const args = crear.mock.calls[0][0] as { sessionId: string; datos: ComparendoDatos };
		expect(args.datos.placa).toBe('ABC123');
		expect(args.datos.monto).toBe('580000');
		expect(args.datos.estado).toBe('Pendiente');
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
	});

	it('valida los campos obligatorios antes de guardar', async () => {
		tauri.register('listar_comparendos', () => []);
		const crear = vi.fn((_args: { sessionId: string; datos: ComparendoDatos }) => comparendo());
		tauri.register('crear_comparendo', crear);

		render(ComparendosPage);
		await screen.findByText('No hay comparendos');

		await fireEvent.click(screen.getByRole('button', { name: 'Registrar Comparendo' }));
		await screen.findByRole('dialog');
		await fireEvent.click(screen.getByRole('button', { name: 'Registrar comparendo' }));

		await waitFor(() => {
			expect(screen.getByRole('alert')).toHaveTextContent('La placa es obligatoria.');
		});
		expect(crear).not.toHaveBeenCalled();
	});

	it('marca un comparendo como pagado tras confirmar', async () => {
		tauri.register('listar_comparendos', () => [comparendo({ id: 3 })]);
		const pagar = vi.fn((_args: { sessionId: string; id: number }) =>
			comparendo({ id: 3, estado: 'Pagado' })
		);
		tauri.register('marcar_pagado_comparendo', pagar);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		await fireEvent.click(screen.getByTitle('Marcar como pagado'));
		const dialogo = await screen.findByRole('dialog');
		expect(dialogo).toHaveTextContent('Marcar comparendo como pagado');

		await fireEvent.click(within(dialogo).getByRole('button', { name: 'Marcar pagado' }));

		await waitFor(() => expect(pagar).toHaveBeenCalledTimes(1));
		const args = pagar.mock.calls[0][0] as { sessionId: string; id: number };
		expect(args.id).toBe(3);
	});

	it('edita un comparendo existente', async () => {
		tauri.register('listar_comparendos', () => [comparendo({ id: 7 })]);
		const actualizar = vi.fn((_args: { sessionId: string; id: number; datos: ComparendoDatos }) =>
			comparendo({ id: 7, monto: '650000.00' })
		);
		tauri.register('actualizar_comparendo', actualizar);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		await fireEvent.click(screen.getByTitle('Editar'));
		expect(await screen.findByRole('dialog')).toHaveTextContent('Editar comparendo #7');

		const montoInput = screen.getByDisplayValue('580000.00');
		await fireEvent.input(montoInput, { target: { value: '650000' } });

		await fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));

		await waitFor(() => expect(actualizar).toHaveBeenCalledTimes(1));
		const args = actualizar.mock.calls[0][0] as {
			sessionId: string;
			id: number;
			datos: ComparendoDatos;
		};
		expect(args.id).toBe(7);
		expect(args.datos.monto).toBe('650000');
	});

	it('elimina un comparendo tras confirmar', async () => {
		tauri.register('listar_comparendos', () => [comparendo({ id: 3 })]);
		const eliminar = vi.fn((_args: { sessionId: string; id: number }) => undefined);
		tauri.register('eliminar_comparendo', eliminar);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		await fireEvent.click(screen.getByTitle('Eliminar'));
		const dialogo = await screen.findByRole('dialog');
		expect(dialogo).toHaveTextContent('Eliminar comparendo');

		await fireEvent.click(within(dialogo).getByRole('button', { name: 'Eliminar' }));

		await waitFor(() => expect(eliminar).toHaveBeenCalledTimes(1));
		const args = eliminar.mock.calls[0][0] as { sessionId: string; id: number };
		expect(args.id).toBe(3);
	});

	it('oculta el botón Eliminar para el rol Operador', async () => {
		setSesion('Operador');
		tauri.register('listar_comparendos', () => [comparendo({ id: 3 })]);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		expect(screen.queryByTitle('Eliminar')).not.toBeInTheDocument();
	});

	it('muestra el botón Eliminar para el rol Supervisor', async () => {
		setSesion('Supervisor');
		tauri.register('listar_comparendos', () => [comparendo({ id: 3 })]);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		expect(screen.getByTitle('Eliminar')).toBeInTheDocument();
	});

	it('filtra por estado con el selector', async () => {
		const listar = vi.fn(
			(_args: { sessionId: string; estado: string | null; placa: string | null }) => [comparendo()]
		);
		tauri.register('listar_comparendos', listar);

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');
		expect(listar).toHaveBeenCalledTimes(1);

		const select = screen.getByLabelText('Filtrar por estado');
		await fireEvent.change(select, { target: { value: 'Pagado' } });

		await waitFor(() => expect(listar).toHaveBeenCalledTimes(2), { timeout: 2000 });
		const args = listar.mock.calls[1][0] as { sessionId: string; estado: string | null };
		expect(args.estado).toBe('Pagado');
	});
});

describe('panel del Agente SIMIT', () => {
	it('muestra «primera corrida en ~10 min» y «próxima: HH:MM» antes de la primera sincronización', async () => {
		tauri.register('listar_comparendos', () => []);
		tauri.register('simit_sync_status', () => infoAgente());

		render(ComparendosPage);

		expect(await screen.findByText('Agente SIMIT')).toBeInTheDocument();
		expect(screen.getByText(/primera corrida en ~10 min/)).toBeInTheDocument();
		expect(screen.getByText(/próxima: 18:45/)).toBeInTheDocument();
	});

	it('muestra «última» y «próxima» tras una corrida', async () => {
		tauri.register('listar_comparendos', () => []);
		tauri.register('simit_sync_status', () =>
			infoAgente({
				ultimaSincronizacion: '2026-08-10T18:09:00-05:00',
				proximaSincronizacion: '2026-08-10T20:09:00-05:00'
			})
		);

		render(ComparendosPage);

		expect(await screen.findByText('Agente SIMIT')).toBeInTheDocument();
		expect(screen.getByText(/última: .*18:09/)).toBeInTheDocument();
		expect(screen.getByText(/próxima: 20:09/)).toBeInTheDocument();
	});

	it('muestra el último error y «aún sin sincronizar» cuando el portal no resuelve (DNS)', async () => {
		tauri.register('listar_comparendos', () => []);
		tauri.register('simit_sync_status', () =>
			infoAgente({
				ultimoError:
					'Portal SIMIT inalcanzable (DNS) — corrida omitida. Reintento en el siguiente ciclo.',
				proximaSincronizacion: '2026-08-10T20:09:00-05:00'
			})
		);

		render(ComparendosPage);

		expect(await screen.findByText(/Último error de sincronización/)).toBeInTheDocument();
		expect(screen.getByText(/aún sin sincronizar/)).toBeInTheDocument();
		expect(screen.queryByText(/primera corrida en ~10 min/)).not.toBeInTheDocument();
	});

	it('no muestra «primera corrida» cuando startDelayMinutes es 0 (sin retraso configurado)', async () => {
		tauri.register('listar_comparendos', () => []);
		tauri.register('simit_sync_status', () =>
			infoAgente({
				startDelayMinutes: 0,
				proximaSincronizacion: '2026-08-10T18:20:00-05:00'
			})
		);

		render(ComparendosPage);

		expect(await screen.findByText('Agente SIMIT')).toBeInTheDocument();
		expect(screen.getByText(/aún sin sincronizar/)).toBeInTheDocument();
		expect(screen.queryByText(/primera corrida en/)).not.toBeInTheDocument();
		expect(screen.getByText(/próxima: 18:20/)).toBeInTheDocument();
	});

	it('muestra el badge «Deshabilitado en config.ini» cuando habilitado es false', async () => {
		tauri.register('listar_comparendos', () => []);
		tauri.register('simit_sync_status', () => infoAgente({ habilitado: false }));

		render(ComparendosPage);

		expect(await screen.findByText('Agente SIMIT')).toBeInTheDocument();
		expect(screen.getByText('Deshabilitado en config.ini')).toBeInTheDocument();
		// El badge sustituye al spinner de «Consultando SIMIT...»
		expect(screen.queryByText(/Consultando SIMIT/)).not.toBeInTheDocument();
		// Los botones de acción siguen visibles para la sincronización manual
		expect(screen.getByRole('button', { name: 'Sincronizar ahora' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Descargar Excel' })).toBeInTheDocument();
	});

	it('oculta el botón «Sincronizar ahora» para el rol Operador', async () => {
		setSesion('Operador');
		tauri.register('listar_comparendos', () => [comparendo()]);
		tauri.register('simit_sync_status', () => infoAgente());

		render(ComparendosPage);
		await screen.findByText('Exceso de velocidad');

		expect(screen.queryByRole('button', { name: 'Sincronizar ahora' })).not.toBeInTheDocument();
	});

	it('muestra el botón «Sincronizar ahora» para el rol Supervisor', async () => {
		setSesion('Supervisor');
		tauri.register('listar_comparendos', () => [comparendo()]);
		tauri.register('simit_sync_status', () => infoAgente());

		render(ComparendosPage);

		// findByRole espera a que el panel del Agente SIMIT termine de cargar
		expect(await screen.findByRole('button', { name: 'Sincronizar ahora' })).toBeInTheDocument();
	});
});
