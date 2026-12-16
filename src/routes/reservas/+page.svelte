<script lang="ts">
	import { onMount } from 'svelte';
	import {
		reservaApi,
		clienteApi,
		autoApi,
		syncWebApi,
		ApiError,
		type Reserva,
		type ReservaDatos,
		type ClienteConPii,
		type Auto,
		type BusinessLists,
		type PagoWeb,
		type CancelacionWebNoAplicada,
		esCanceladaPendienteRevision
	} from '#lib/api.ts';
	import { ejecutarCicloSyncWeb, suscribirCicloSyncWeb } from '#lib/api/syncWebPoller.ts';
	import { session } from '#lib/stores/session.svelte.ts';
	import { businessLists } from '#lib/stores/business.svelte.ts';
	import { toast } from '#lib/stores/toast.svelte.ts';
	import { formatCOP, formatDate, formatLocalDateISO } from '#lib/utils/format.ts';
	import { calcularDiasHoras } from '#lib/utils/calcularDiasHoras.ts';
	import { guardSesion, haySesion } from '#lib/utils/guards.ts';
	import DataTable from '#lib/components/DataTable.svelte';
	import Modal from '#lib/components/Modal.svelte';
	import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
	import FormField from '#lib/components/FormField.svelte';
	import SearchSelect, { type SearchSelectOpcion } from '#lib/components/SearchSelect.svelte';
	import ClienteFormModal from '#lib/components/ClienteFormModal.svelte';
	import DocumentosDigitalizadosModal from '#lib/components/DocumentosDigitalizadosModal.svelte';
	import OrdenReserva from '#lib/components/reports/OrdenReserva.svelte';
	import AvisoImpresion from '#lib/components/AvisoImpresion.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import { imprimirDocumento } from '#lib/utils/imprimir.ts';
	import { goto } from '$app/navigation';

	const sid = () => session.token ?? '';

	let reservas = $state<Reserva[]>([]);
	let proximas = $state<Reserva[]>([]);
	let clientes = $state<ClienteConPii[]>([]);
	let autos = $state<Auto[]>([]);
	// Token de garantía de cada reserva web, por `idReserva` local. Sin esto el
	// operador no sabe si el cobro es posible antes de prometerlo.
	let pagosWeb = $state<Record<number, PagoWeb>>({});
	// Cancelaciones web que el mostrador no pudo aplicar (renta activa, rechazo):
	// solo están en la bitácora, así que se muestran aquí o no se ven.
	let cancelacionesWeb = $state<CancelacionWebNoAplicada[]>([]);
	// TAREA 3.2 (Bloque 3 — Performance): `lists` se sirve desde el store
	// global `businessLists` (cache TTL 5 min, invalidable).
	const lists = $derived<BusinessLists | null>(businessLists.lists);

	// ¿El rol actual puede eliminar registros? (roles_con_eliminar de config.ini)
	const puedeEliminar = $derived(
		(lists?.rolesConEliminar ?? ['Administrador', 'Supervisor']).includes(session.user?.rol ?? '')
	);
	let loading = $state(true);

	// Filtros
	let busqueda = $state('');
	let estadoFiltro = $state('');
	let searchTimer: ReturnType<typeof setTimeout> | undefined;

	// Modal crear/editar
	let modalOpen = $state(false);
	let editando = $state(false);
	let editandoId = $state<number | null>(null);
	let guardando = $state(false);
	let form = $state<ReservaDatos>(defaultForm());
	let formError = $state('');

	// Modal cliente embebido (crear cliente sin salir de la reserva)
	let clienteModalOpen = $state(false);

	// Modal imprimir
	let imprimirReserva = $state<Reserva | null>(null);

	// Cancelar / eliminar
	let cancelarId = $state<number | null>(null);
	let cancelarNombre = $state('');
	let cancelando = $state(false);
	let eliminarId = $state<number | null>(null);
	let eliminando = $state(false);

	// Sincronización con la plataforma Web (Neon PostgreSQL)
	let sincronizandoWeb = $state(false);
	let pendientesWebCount = $state(0);
	// Motivo del fallo del feed incremental; `null` = feed funcionando.
	let avisoFeedWeb = $state<string | null>(null);

	// Modal de visualización e impresión de documentos digitalizados (Web)
	let verDocsOpen = $state(false);
	let docsReservaCode = $state('');
	let docsClienteNombre = $state('');

	function extraerCodigoWeb(r: Reserva): string | null {
		if (!r.observaciones) return null;
		const match = r.observaciones.match(/\[ORIGEN:\s*WEB\s*-\s*([^\]]+)\]/i);
		return match ? match[1].trim() : null;
	}

	function abrirDocumentos(codigo: string, cliente: string) {
		docsReservaCode = codigo;
		docsClienteNombre = cliente;
		verDocsOpen = true;
	}

	function defaultForm(): ReservaDatos {
		const hoy = new Date();
		// Local, no UTC: `toISOString()` salta al día siguiente en zonas con
		// offset negativo (Colombia UTC-5) después de las 7:00 PM.
		const maniana = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() + 1);
		const iso = (d: Date) => formatLocalDateISO(d);
		return {
			idCliente: null,
			nombreCliente: '',
			nacionalidad: '',
			categoriaVehiculo: 'Auto Económico',
			placaAsignada: '',
			fechaRecogida: iso(hoy),
			horaRecogida: '',
			ubicacionRecogida: '',
			fechaRetorno: iso(maniana),
			horaRetorno: '',
			ubicacionRetorno: '',
			diasCalculados: 1,
			horasExtras: 0,
			valorDia: '',
			valorHoraAdic: '',
			costoLavado: '',
			abono: '',
			total: '',
			observaciones: '',
			estado: 'Confirmada'
		};
	}

	// ── Calculadora en vivo ──
	const totalCalc = $derived(
		(parseFloat(form.valorDia) || 0) * form.diasCalculados +
			(parseFloat(form.valorHoraAdic) || 0) * form.horasExtras +
			(parseFloat(form.costoLavado) || 0)
	);
	const saldoCalc = $derived(Math.max(0, totalCalc - (parseFloat(form.abono) || 0)));

	function recalcularDias() {
		// Regla unificada (espejo del cierre de renta): cada 24 h = 1 día;
		// excedente ≤ 3 h → horas extras; excedente > 3 h → día completo.
		const { dias, horas } = calcularDiasHoras(
			form.fechaRecogida,
			form.horaRecogida ?? '',
			form.fechaRetorno,
			form.horaRetorno ?? ''
		);
		form.diasCalculados = dias;
		form.horasExtras = horas;
	}

	function onClienteChange(v: string) {
		form.idCliente = v === '' ? null : Number(v);
		const c = clientes.find((x) => x.cliente.id === form.idCliente);
		form.nombreCliente = c?.cliente.nombreCompleto ?? '';
		form.nacionalidad = c?.cliente.nacionalidad ?? '';
	}

	// Opciones para el combo de cliente (filtra por nombre y número de documento).
	const opcionesClientes = $derived<SearchSelectOpcion[]>(
		clientes.map((c) => ({
			value: String(c.cliente.id),
			label: c.cliente.nombreCompleto,
			sub: [c.cliente.tipoDoc ?? '', c.cliente.noDoc ?? ''].filter(Boolean).join(' ').trim()
		}))
	);

	// Cliente creado desde el modal embebido: autoseleccionarlo en la reserva
	async function onNuevoClienteGuardado(r: ClienteConPii) {
		clienteModalOpen = false;
		const c = r.cliente;
		form.idCliente = c.id;
		form.nombreCliente = c.nombreCompleto;
		form.nacionalidad = c.nacionalidad ?? '';
		toast.success(`Cliente ${c.nombreCompleto} creado y seleccionado.`);
		try {
			clientes = await clienteApi.listar(sid());
		} catch {
			/* la selección ya quedó aplicada; la lista se refresca en la próxima carga */
		}
	}

	// ── Categorías y Vehículos ──
	const CATEGORIAS_FRECUENTES = [
		'Auto Económico',
		'Auto Automático',
		'Auto Mecánico',
		'Auto Sedán / Intermedio',
		'Camioneta / SUV',
		'Camioneta Automática',
		'Camioneta 4x4',
		'Van',
		'Lujo',
		'Moto'
	];

	const categoriasDisponibles = $derived.by(() => {
		const set = new Set<string>();
		CATEGORIAS_FRECUENTES.forEach((c) => set.add(c));
		(lists?.tiposAuto ?? []).forEach((t) => set.add(t));
		autos.forEach((a) => {
			if (a.tipo) set.add(a.tipo);
		});
		return Array.from(set);
	});

	// Opciones para el combo de vehículo (TODOS los vehículos de la flota, no restringidos)
	const opcionesAutos = $derived<SearchSelectOpcion[]>(
		autos.map((a) => {
			const info = [
				a.tipo,
				a.transmision ? `Trans. ${a.transmision}` : null,
				a.color,
				a.estado ? `[${a.estado}]` : null
			]
				.filter(Boolean)
				.join(' · ');
			return {
				value: a.placa,
				label: `${a.placa} · ${a.marca} ${a.modelo}`,
				sub: info
			};
		})
	);

	const autoSeleccionado = $derived(
		form.placaAsignada ? autos.find((a) => a.placa === form.placaAsignada) : null
	);

	function onAutoChange(placa: string) {
		form.placaAsignada = placa;
		if (placa) {
			const a = autos.find((x) => x.placa === placa);
			if (a) {
				if (
					!form.categoriaVehiculo ||
					form.categoriaVehiculo === 'Automóvil' ||
					form.categoriaVehiculo === 'Auto Económico'
				) {
					form.categoriaVehiculo = a.tipo || `${a.marca} ${a.modelo}`;
				}
			}
		}
	}

	// Modal asignación rápida de vehículo
	let asignarModalOpen = $state(false);
	let asignarReserva = $state<Reserva | null>(null);
	let asignarCategoria = $state('');
	let asignarPlaca = $state('');
	let asignandoVehiculo = $state(false);
	let asignarError = $state('');

	const autoAsignarSeleccionado = $derived(
		asignarPlaca ? autos.find((a) => a.placa === asignarPlaca) : null
	);

	function abrirAsignarVehiculo(r: Reserva) {
		asignarReserva = r;
		asignarCategoria = r.categoriaVehiculo ?? '';
		asignarPlaca = r.placaAsignada ?? '';
		asignarError = '';
		asignarModalOpen = true;
	}

	function onAsignarAutoChange(placa: string) {
		asignarPlaca = placa;
		if (placa) {
			const a = autos.find((x) => x.placa === placa);
			if (
				a &&
				(!asignarCategoria || asignarCategoria === '—' || asignarCategoria === 'Por definir')
			) {
				asignarCategoria = a.tipo || `${a.marca} ${a.modelo}`;
			}
		}
	}

	async function guardarAsignacionVehiculo() {
		if (!asignarReserva) return;
		asignandoVehiculo = true;
		asignarError = '';
		try {
			const cat = asignarCategoria.trim() || null;
			const placa = asignarPlaca.trim() || null;
			await reservaApi.asignarVehiculo(sid(), asignarReserva.id, cat, placa);
			toast.success(
				placa
					? `Vehículo ${placa} asignado a la reserva #${asignarReserva.id}.`
					: `Categoría "${cat ?? 'General'}" asignada a la reserva #${asignarReserva.id}.`
			);
			asignarModalOpen = false;
			await Promise.all([cargar(), cargarProximas()]);
		} catch (e) {
			asignarError = e instanceof ApiError ? e.message : 'No se pudo asignar el vehículo.';
		} finally {
			asignandoVehiculo = false;
		}
	}

	// ── Carga de datos ──
	async function cargar() {
		if (!haySesion()) return;
		loading = true;
		try {
			const [filas] = await Promise.all([
				reservaApi.listar(sid(), busqueda.trim() || undefined, estadoFiltro || undefined),
				// El vínculo con la web va en paralelo: si falla, la tabla se pinta
				// igual y solo la columna de garantía queda vacía.
				cargarPagosWeb()
			]);
			reservas = filas;
		} catch (e) {
			toast.error(e instanceof ApiError ? e.message : 'No se pudieron cargar las reservas.');
		} finally {
			loading = false;
		}
	}

	/** Recarga los tokens de garantía y los indexa por reserva local. */
	async function cargarPagosWeb() {
		if (!haySesion()) return;
		try {
			const pagos = await syncWebApi.listarPagos(sid());
			const indexado: Record<number, PagoWeb> = {};
			for (const p of pagos) {
				if (p.idReserva) indexado[p.idReserva] = p;
			}
			pagosWeb = indexado;
		} catch {
			pagosWeb = {};
		}
	}

	/**
	 * Cancelaciones web que el mostrador no aplicó (renta activa o rechazo).
	 *
	 * El espejo del pago dice `CANCELADA`, pero la reserva sigue viva: sin este
	 * listado el operador solo lo sabría si lee el toast del ciclo.
	 */
	async function cargarCancelacionesWeb() {
		if (!haySesion()) return;
		try {
			cancelacionesWeb = await syncWebApi.cancelacionesNoAplicadas(sid(), 20);
		} catch {
			cancelacionesWeb = [];
		}
	}

	async function verificarPendientesWeb() {
		if (!haySesion()) return;
		try {
			const res = await syncWebApi.consultarPendientes(undefined, undefined, sid());
			if (res.ok) {
				pendientesWebCount = res.count;
			}
		} catch {
			pendientesWebCount = 0;
		}
	}

	// «Sincronizar ahora»: mismo ciclo que el poller (feed incremental + cursor
	// local). Si la web aún no expone /api/sync/events, cae al flujo clásico de
	// pendientes (ver syncWebApi.sincronizarEventos).
	async function sincronizarConWeb() {
		if (!haySesion()) return;
		sincronizandoWeb = true;
		try {
			const res = await ejecutarCicloSyncWeb(sid());
			// El ciclo también anula reservas cuando la web cancela: si no se
			// muestra, el cambio ocurre sin que nadie lo vea.
			const partes: string[] = [];
			if (res.importadas > 0) partes.push(`${res.importadas} reserva(s) web importada(s)`);
			if (res.actualizadas > 0) partes.push(`${res.actualizadas} pago(s) actualizado(s)`);
			if (res.canceladas > 0)
				partes.push(`${res.canceladas} reserva(s) anulada(s) por cancelación en la web`);
			// Una cancelación con renta en curso no se aplica: queda para revisión.
			if (res.requierenRevision > 0)
				partes.push(
					`${res.requierenRevision} cancelación(es) con renta activa pendiente(s) de revisión`
				);

			if (res.errores.length > 0) {
				toast.error(
					`Sincronización con avisos${partes.length > 0 ? ` (${partes.join('; ')})` : ''}: ${res.errores.join(', ')}`
				);
				for (const e of res.errores) avisosCiclo.add(e);
			} else if (partes.length > 0) {
				toast.success(`Sincronización: ${partes.join('; ')}.`);
			} else if (avisoFeedWeb) {
				toast.error('No se pudo consultar el feed de eventos de la web; ver el aviso en pantalla.');
			} else {
				toast.info('Todo al día: no hay reservas web nuevas.');
			}
			await Promise.all([
				cargar(),
				cargarProximas(),
				verificarPendientesWeb(),
				// El panel de cancelaciones no depende de los filtros: se recarga con el
				// ciclo y no en cada búsqueda.
				cargarCancelacionesWeb()
			]);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Error al conectar con el servidor web.');
		} finally {
			sincronizandoWeb = false;
		}
	}

	// Avisos del ciclo ya mostrados. Un rechazo de vínculo (409) no se reintenta,
	// así que si solo se avisara al pulsar «Sincronizar» el operador no se
	// enteraría nunca; y un fallo transitorio no debe repetir el mismo toast en
	// cada ciclo.
	const avisosCiclo = new Set<string>();

	// Las importaciones del poller no deben dejar la tabla desfasada. Todo
	// ciclo (del poller o del botón) pasa por aquí, así que este es también el
	// único sitio que refleja el estado del feed: el aviso se limpia solo con un
	// ciclo completo, nunca con uno caído.
	onMount(() =>
		suscribirCicloSyncWeb((res) => {
			if (res.feedFallido) avisoFeedWeb = res.feedFallido;
			else if (res.ok) avisoFeedWeb = null;
			if (
				res.importadas > 0 ||
				res.actualizadas > 0 ||
				res.canceladas > 0 ||
				res.requierenRevision > 0
			)
				void Promise.all([
					cargar(),
					cargarProximas(),
					verificarPendientesWeb(),
					cargarCancelacionesWeb()
				]);
			// La anulación la hizo el ciclo y no el usuario: se avisa también cuando
			// llega del poller, o el cambio de estado aparecería solo.
			if (res.canceladas > 0)
				toast.info(`${res.canceladas} reserva(s) anulada(s) desde la web por cancelación.`);
			// Lo que la web rechazó (409) o el ciclo no pudo confirmar se avisa también
			// cuando llega del poller, una sola vez por texto.
			const nuevos = res.errores.filter((e) => !avisosCiclo.has(e));
			for (const e of nuevos) avisosCiclo.add(e);
			if (nuevos.length > 0) toast.error(`Sincronización: ${nuevos.join(' | ')}`);
		})
	);

	async function cargarProximas() {
		if (!haySesion()) return;
		try {
			proximas = await reservaApi.proximas(sid(), 5);
		} catch {
			proximas = [];
		}
	}

	onMount(async () => {
		if (!guardSesion()) return;
		// TAREA 3.2 + 3.3 (Bloque 3 — Performance):
		//  - `businessLists.ensure` carga las listas si no están en cache
		//    (TTL 5 min) o reutiliza las cacheadas — evita 1 round-trip por
		//    cada navegación a /reservas.
		//  - `Promise.all` paraleliza las 4 cargas independientes que antes
		//    corrían en secuencia (listas → clientes → autos → proximas) →
		//    4 round-trips en paralelo en vez de 4 secuenciales.
		await Promise.all([
			verificarPendientesWeb(),
			cargarCancelacionesWeb(),
			businessLists.ensure(sid()).catch(() => null),
			clienteApi
				.listar(sid())
				.then((c) => (clientes = c))
				.catch(() => (clientes = [])),
			autoApi
				.listar(sid())
				.then((a) => (autos = a))
				.catch(() => (autos = [])),
			cargarProximas()
		]);
		// La carga inicial de reservas la dispara el $effect de filtros (una sola vez)
	});

	let primerCiclo = true;
	$effect(() => {
		const term = busqueda;
		const _est = estadoFiltro;
		if (primerCiclo) {
			primerCiclo = false;
			cargar();
			return;
		}
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => cargar(), term.trim() ? 350 : 0);
		return () => clearTimeout(searchTimer);
	});

	// ── CRUD ──
	function abrirNuevo() {
		form = defaultForm();
		editando = false;
		editandoId = null;
		formError = '';
		modalOpen = true;
	}

	function abrirEditar(r: Reserva) {
		form = {
			idCliente: r.idCliente,
			nombreCliente: r.nombreCliente,
			nacionalidad: r.nacionalidad ?? '',
			categoriaVehiculo: r.categoriaVehiculo ?? 'Auto Económico',
			placaAsignada: r.placaAsignada ?? '',
			fechaRecogida: r.fechaRecogida,
			horaRecogida: r.horaRecogida ?? '',
			ubicacionRecogida: r.ubicacionRecogida ?? '',
			fechaRetorno: r.fechaRetorno,
			horaRetorno: r.horaRetorno ?? '',
			ubicacionRetorno: r.ubicacionRetorno ?? '',
			diasCalculados: r.diasCalculados,
			horasExtras: r.horasExtras,
			valorDia: r.valorDia,
			valorHoraAdic: r.valorHoraAdic,
			costoLavado: r.costoLavado,
			abono: r.abono,
			total: r.total,
			observaciones: r.observaciones ?? '',
			estado: r.estado
		};
		editando = true;
		editandoId = r.id;
		formError = '';
		modalOpen = true;
	}

	async function guardar() {
		formError = '';
		if (!form.nombreCliente.trim()) {
			formError = 'El nombre del cliente es obligatorio.';
			return;
		}
		if (!form.fechaRecogida || !form.fechaRetorno) {
			formError = 'Las fechas de recogida y retorno son obligatorias.';
			return;
		}
		if (form.fechaRetorno < form.fechaRecogida) {
			formError = 'La fecha de retorno no puede ser anterior a la recogida.';
			return;
		}
		// El backend recalcula el total, pero se envía coherente con la calculadora
		form.total = totalCalc.toFixed(2);
		guardando = true;
		try {
			if (editando && editandoId !== null) {
				await reservaApi.actualizar(sid(), editandoId, form);
				toast.success(`Reserva #${editandoId} actualizada.`);
			} else {
				const creada = await reservaApi.crear(sid(), form);
				toast.success(`Reserva #${creada.id} creada.`);
			}
			modalOpen = false;
			await Promise.all([cargar(), cargarProximas()]);
		} catch (e) {
			formError = e instanceof ApiError ? e.message : 'No se pudo guardar la reserva.';
		} finally {
			guardando = false;
		}
	}

	async function confirmarCancelar() {
		if (cancelarId === null) return;
		cancelando = true;
		try {
			const r = await reservaApi.cancelar(sid(), cancelarId);
			toast.success(
				r.cancelada
					? `Reserva #${cancelarId} cancelada.`
					: `La reserva #${cancelarId} ya estaba cancelada.`
			);
			cancelarId = null;
			await Promise.all([cargar(), cargarProximas()]);
		} catch (e) {
			toast.error(e instanceof ApiError ? e.message : 'No se pudo cancelar la reserva.');
		} finally {
			cancelando = false;
		}
	}

	async function confirmarEliminar() {
		if (eliminarId === null) return;
		eliminando = true;
		try {
			await reservaApi.eliminar(sid(), eliminarId);
			toast.success('Reserva eliminada.');
			eliminarId = null;
			await Promise.all([cargar(), cargarProximas()]);
		} catch (e) {
			toast.error(e instanceof ApiError ? e.message : 'No se pudo eliminar la reserva.');
		} finally {
			eliminando = false;
		}
	}

	// ── Impresión ──
	function abrirImprimir(r: Reserva) {
		imprimirReserva = r;
	}

	// ── Crear renta desde una reserva ──
	// Navega a /rentas?desdeReserva=<id>: la página de rentas abre el formulario
	// precargado con cliente, vehículo, fechas y tarifas de esta reserva.
	function crearRentaDesdeReserva(r: Reserva) {
		goto(`/rentas?desdeReserva=${r.id}`);
	}

	function imprimir() {
		imprimirDocumento();
	}

	function cerrarImpresion() {
		imprimirReserva = null;
		if (typeof document !== 'undefined') {
			document.body.classList.remove('printing');
		}
	}

	// ── Presentación ──
	function estadoClases(estado: string): string {
		if (estado === 'Confirmada') return 'bg-primary/10 text-primary border-primary/25';
		if (estado === 'Pendiente') return 'bg-alerta/10 text-alerta border-alerta/25';
		if (estado === 'Cancelada') return 'bg-peligro/10 text-peligro border-peligro/25';
		if (estado === 'Completada')
			return 'bg-estado-activo/10 text-estado-activo border-estado-activo/25';
		return 'bg-text-secondary/10 text-text-secondary border-text-secondary/25';
	}

	/** Fecha legible de una vigencia ISO (date o datetime). */
	function fechaToken(iso: string): string {
		const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
		if (Number.isNaN(d.getTime())) return iso;
		return d.toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric' });
	}

	/** Días que le quedan al token (negativo = ya venció; null = sin fecha). */
	function diasToken(iso: string | null): number | null {
		if (!iso) return null;
		const t = Date.parse(iso.length === 10 ? `${iso}T23:59:59` : iso);
		if (Number.isNaN(t)) return null;
		return Math.floor((t - Date.now()) / 86_400_000);
	}

	/**
	 * Estado del token de garantía de una reserva web.
	 *
	 * El operador necesita saber si el cobro es posible ANTES de prometerlo: un
	 * token vencido o rechazado no se puede cobrar aunque la reserva siga viva.
	 */
	function garantiaDe(p: PagoWeb) {
		const estado = (p.tokenStatus ?? '').trim().toUpperCase();
		const dias = diasToken(p.tokenValidUntil);
		const aprobado = estado === 'OK' || estado === 'APPROVED' || estado === 'ACTIVE';
		const cobrable = aprobado && (dias === null || dias >= 0);

		let titulo: string;
		if (!estado) titulo = 'Sin token';
		else if (!aprobado) titulo = estado.charAt(0) + estado.slice(1).toLowerCase();
		else if (dias !== null && dias < 0) titulo = 'Token vencido';
		else titulo = 'Cobrable';

		const detalle =
			!p.tokenValidUntil || dias === null
				? 'sin fecha de vigencia'
				: dias < 0
					? `venció el ${fechaToken(p.tokenValidUntil)}`
					: dias === 0
						? 'vence hoy'
						: dias === 1
							? 'vence mañana'
							: `vence en ${dias} días`;

		const clases = cobrable
			? 'bg-estado-activo/10 text-estado-activo border-estado-activo/30'
			: 'bg-peligro/10 text-peligro border-peligro/30';

		return { cobrable, titulo, detalle, clases };
	}

	function fmtHora(h: string | null): string {
		if (!h) return '—';
		const [hh, mm] = h.split(':');
		return `${hh}:${mm}`;
	}

	const tablaReservas = $derived(reservas as unknown as Record<string, unknown>[]);

	const columnas = [
		{ key: 'id', header: 'No.' },
		{ key: 'cliente', header: 'Cliente' },
		{ key: 'vehiculo', header: 'Vehículo' },
		{ key: 'recogida', header: 'Recogida' },
		{ key: 'retorno', header: 'Retorno' },
		{ key: 'financiero', header: 'Total / Abono' },
		{ key: 'garantia', header: 'Garantía web' },
		{ key: 'estado', header: 'Estado' },
		{ key: 'acciones', header: '', align: 'right' as const }
	];
</script>

<svelte:head>
	<title>Reservas — Dinamo Rent ERP</title>
</svelte:head>

<div class="space-y-5">
	<!-- Encabezado -->
	<div class="flex flex-wrap items-center justify-between gap-3">
		<div>
			<h2 class="text-2xl font-bold text-text-primary">Reservas</h2>
			<p class="text-sm text-text-secondary mt-0.5">
				{reservas.length} reserva{reservas.length === 1 ? '' : 's'} · orden imprimible incluida
			</p>
		</div>
		<div class="flex items-center gap-2.5">
			<button
				class="relative inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold border border-primary/30 bg-primary/5 hover:bg-primary/10 text-primary transition-all disabled:opacity-60 cursor-pointer"
				onclick={sincronizarConWeb}
				disabled={sincronizandoWeb}
				title="Sincronizar ahora las reservas y tokens de pago de la página Web"
			>
				{#if sincronizandoWeb}
					<svg
						class="animate-spin w-4 h-4 text-primary"
						xmlns="http://www.w3.org/2000/svg"
						fill="none"
						viewBox="0 0 24 24"
					>
						<circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"
						></circle>
						<path
							class="opacity-75"
							fill="currentColor"
							d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
						></path>
					</svg>
					<span>Sincronizando...</span>
				{:else}
					<svg
						xmlns="http://www.w3.org/2000/svg"
						class="w-4 h-4"
						fill="none"
						viewBox="0 0 24 24"
						stroke="currentColor"
						stroke-width="2"
					>
						<path
							stroke-linecap="round"
							stroke-linejoin="round"
							d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99"
						/>
					</svg>
					<span>Sincronizar ahora</span>
					{#if pendientesWebCount > 0}
						<span
							class="inline-flex items-center justify-center px-1.5 py-0.5 text-[10px] font-black rounded-full bg-primary text-white animate-pulse"
						>
							{pendientesWebCount}
						</span>
					{/if}
				{/if}
			</button>

			<button class="btn-primary" onclick={abrirNuevo}>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					class="w-4 h-4"
					fill="none"
					viewBox="0 0 24 24"
					stroke="currentColor"
					stroke-width="2"
					><path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg
				>
				Nueva Reserva
			</button>
		</div>
	</div>

	<!-- Aviso persistente: el feed incremental falló y el mostrador está usando el
	     flujo clásico de pendientes, que no informa de tokens renovados o vencidos.
	     Sin esto, una Fase A rota pasaría inadvertida. -->
	{#if avisoFeedWeb}
		<div
			class="rounded-lg bg-peligro/10 border border-peligro/30 px-4 py-3 text-sm text-peligro"
			role="alert"
		>
			<p class="font-semibold">El feed de eventos de la web está fallando.</p>
			<p class="mt-0.5">
				Se está sincronizando con el flujo clásico de pendientes, que no avisa de tokens renovados o
				vencidos. Detalle: {avisoFeedWeb}
			</p>
		</div>
	{/if}

	<!-- Cancelaciones web sin aplicar: la web anuló la reserva pero el mostrador no
	     (renta activa o rechazo), así que la reserva sigue viva. Es el único sitio
	     donde ese caso se ve sin entrar a /auditoria. -->
	{#if cancelacionesWeb.length > 0}
		<div class="rounded-xl border border-alerta/30 bg-alerta/5 px-4 py-3">
			<div class="flex items-center gap-2 mb-2">
				<span class="w-2 h-2 rounded-full bg-alerta"></span>
				<h3 class="text-xs font-bold uppercase tracking-wider text-alerta">
					Cancelaciones web sin aplicar ({cancelacionesWeb.length})
				</h3>
			</div>
			<ul class="space-y-1.5">
				{#each cancelacionesWeb as c}
					<li class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
						<span
							class="font-bold text-primary tabular-nums"
							title="Reserva local que la web pidió anular"
						>
							#{String(c.idReserva).padStart(4, '0')}
						</span>
						<span class="text-text-secondary">{c.codigo}</span>
						<span class="text-alerta">· {c.motivo}</span>
						<span class="text-text-secondary/70 ms-auto tabular-nums">{c.fecha.slice(0, 16)}</span>
					</li>
				{/each}
			</ul>
			<p class="mt-2 text-[11px] text-text-secondary">
				La web canceló estas reservas y el mostrador no las anuló: revísalas a mano antes de
				entregar o cobrar el vehículo.
			</p>
		</div>
	{/if}

	<!-- Próximas reservas -->
	{#if proximas.length > 0}
		<div class="rounded-xl border border-primary/20 bg-primary/5 px-4 py-3">
			<div class="flex items-center gap-2 mb-2">
				<span class="w-2 h-2 rounded-full bg-primary animate-pulse"></span>
				<h3 class="text-xs font-bold uppercase tracking-wider text-primary">
					Próximas entregas ({proximas.length})
				</h3>
			</div>
			<div class="flex flex-wrap gap-2">
				{#each proximas as p}
					<span
						class="inline-flex items-center gap-1.5 rounded-lg border border-primary/25 bg-surface px-2.5 py-1.5 text-[11px] font-semibold transition-transform hover:scale-[1.02] cursor-default"
						title={`${p.nombreCliente} · ${p.categoriaVehiculo ?? ''} ${p.placaAsignada ? `· ${p.placaAsignada}` : ''}`}
					>
						<span class="w-1.5 h-1.5 rounded-full bg-current text-primary"></span>
						{formatDate(p.fechaRecogida)}{p.horaRecogida ? ` ${fmtHora(p.horaRecogida)}` : ''} · {p.nombreCliente}
					</span>
				{/each}
			</div>
		</div>
	{/if}

	<!-- Filtros -->
	<div class="flex flex-wrap items-center gap-3">
		<div class="relative grow max-w-sm">
			<svg
				xmlns="http://www.w3.org/2000/svg"
				class="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-text-secondary/60 pointer-events-none"
				fill="none"
				viewBox="0 0 24 24"
				stroke="currentColor"
				stroke-width="2"
				><path
					stroke-linecap="round"
					stroke-linejoin="round"
					d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
				/></svg
			>
			<input
				class="input pl-9"
				type="search"
				placeholder="Buscar por cliente, placa o nacionalidad..."
				bind:value={busqueda}
			/>
		</div>
		<select class="input w-auto" bind:value={estadoFiltro} aria-label="Filtrar por estado">
			<option value="">Todos los estados</option>
			{#each lists?.estadosReserva ?? ['Pendiente', 'Confirmada', 'Cancelada', 'Completada'] as est}
				<option value={est}>{est}</option>
			{/each}
		</select>
	</div>

	<!-- Tabla -->
	{#if loading}
		<div class="card flex items-center justify-center py-16">
			<div class="flex flex-col items-center gap-3">
				<svg
					class="animate-spin h-8 w-8 text-primary"
					xmlns="http://www.w3.org/2000/svg"
					fill="none"
					viewBox="0 0 24 24"
					><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"
					></circle><path
						class="opacity-75"
						fill="currentColor"
						d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
					></path></svg
				>
				<p class="text-sm text-text-secondary">Cargando reservas...</p>
			</div>
		</div>
	{:else}
		<DataTable
			columns={columnas}
			items={tablaReservas}
			emptyTitle="No hay reservas"
			emptyDescription="Crea la primera reserva con el botón «Nueva Reserva»."
			emptyIcon="calendar"
		>
			{#snippet children(col, item)}
				{@const r = item as unknown as Reserva}
				{#if col.key === 'id'}
					<div class="flex items-center gap-1.5">
						<span class="font-bold text-primary tabular-nums">#{String(r.id).padStart(4, '0')}</span
						>
						{#if r.observaciones?.includes('[ORIGEN: WEB')}
							<span
								class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-500/15 text-sky-600 border border-sky-500/30 whitespace-nowrap"
								title="Reserva originada en la Web y pagada online"
							>
								🌐 WEB
							</span>
						{/if}
					</div>
				{:else if col.key === 'cliente'}
					<div class="max-w-50">
						<p class="font-semibold text-text-primary truncate">{r.nombreCliente}</p>
						{#if r.nacionalidad}
							<p class="text-xs text-text-secondary truncate">{r.nacionalidad}</p>
						{/if}
					</div>
				{:else if col.key === 'vehiculo'}
					<div>
						<p class="text-text-primary font-medium">{r.categoriaVehiculo || 'Por definir'}</p>
						{#if r.placaAsignada}
							<button
								type="button"
								class="inline-flex items-center gap-1 mt-0.5 px-2 py-0.5 rounded-md bg-primary/10 hover:bg-primary/20 text-primary text-xs font-mono font-semibold transition-colors cursor-pointer"
								onclick={() => abrirAsignarVehiculo(r)}
								title="Vehículo asignado. Clic para cambiar o reasignar."
							>
								<Icon name="car" class="w-3.5 h-3.5" />
								{r.placaAsignada}
							</button>
						{:else}
							<button
								type="button"
								class="inline-flex items-center gap-1 mt-0.5 px-2 py-0.5 rounded-md border border-dashed border-alerta/60 bg-alerta/5 hover:bg-alerta/15 text-alerta text-[11px] font-medium transition-colors cursor-pointer"
								onclick={() => abrirAsignarVehiculo(r)}
								title="Sin placa asignada. Clic para asignar vehículo."
							>
								<span>⚠️ Por asignar</span>
								<span class="underline text-[10px]">Asignar</span>
							</button>
						{/if}
					</div>
				{:else if col.key === 'recogida'}
					<div class="whitespace-nowrap">
						<p class="text-text-primary tabular-nums">
							{formatDate(r.fechaRecogida)}
							<span class="text-text-secondary">{fmtHora(r.horaRecogida)}</span>
						</p>
						{#if r.ubicacionRecogida}
							<p class="text-xs text-text-secondary truncate max-w-40">
								{r.ubicacionRecogida}
							</p>
						{/if}
					</div>
				{:else if col.key === 'retorno'}
					<div class="whitespace-nowrap">
						<p class="text-text-primary tabular-nums">
							{formatDate(r.fechaRetorno)}
							<span class="text-text-secondary">{fmtHora(r.horaRetorno)}</span>
						</p>
						<p class="text-xs text-text-secondary">
							{r.diasCalculados} día{r.diasCalculados === 1 ? '' : 's'}{r.horasExtras > 0
								? ` + ${r.horasExtras}h`
								: ''}
						</p>
					</div>
				{:else if col.key === 'financiero'}
					<div class="text-right whitespace-nowrap">
						<p class="font-bold text-text-primary tabular-nums">{formatCOP(r.total)}</p>
						<p class="text-xs text-text-secondary tabular-nums">Abono: {formatCOP(r.abono)}</p>
					</div>
				{:else if col.key === 'garantia'}
					{@const pago = pagosWeb[r.id]}
					{#if !pago}
						<span
							class="text-xs text-text-secondary/60"
							title="Reserva sin token de garantía de la web">—</span
						>
					{:else}
						{@const g = garantiaDe(pago)}
						<div class="flex flex-col items-start gap-1">
							<span
								class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap {g.clases}"
								title={`Token de garantía PlacetoPay de la reserva web ${pago.codigo}: ${pago.tokenStatus ?? 'sin estado'}`}
							>
								<span class="w-1.5 h-1.5 rounded-full bg-current opacity-70"></span>
								{g.titulo}
							</span>
							<span class="text-[11px] text-text-secondary whitespace-nowrap">{g.detalle}</span>
							{#if esCanceladaPendienteRevision(pago.estadoWeb)}
								<span
									class="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold bg-alerta/15 text-alerta border border-alerta/30 whitespace-nowrap"
									title="La web la canceló, pero hay una renta activa: no se anuló y queda pendiente de revisión"
								>
									Cancelada web · revisar
								</span>
							{:else if pago.estadoWeb === 'CANCELADA'}
								<span
									class="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold bg-peligro/15 text-peligro border border-peligro/30 whitespace-nowrap"
									title="Cancelada en la web"
								>
									Cancelada web
								</span>
							{:else if pago.estadoWeb}
								<span class="text-[10px] uppercase tracking-wide text-text-secondary/70">
									{pago.estadoWeb}
								</span>
							{/if}
						</div>
					{/if}
				{:else if col.key === 'estado'}
					<span
						class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap {estadoClases(
							r.estado
						)}"
					>
						<span class="w-1.5 h-1.5 rounded-full bg-current opacity-70"></span>
						{r.estado}
					</span>
				{:else if col.key === 'acciones'}
					<div class="flex items-center justify-end gap-1">
						{#if extraerCodigoWeb(r)}
							<button
								class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-primary bg-primary/10 hover:bg-primary/20 transition-colors"
								title="Ver / Imprimir documentos digitalizados (Cédula y Licencia)"
								aria-label="Ver documentos web de la reserva #{r.id}"
								onclick={() => abrirDocumentos(extraerCodigoWeb(r)!, r.nombreCliente)}
							>
								<Icon name="id-card" class="w-3.5 h-3.5" />
								<span class="hidden md:inline">Documentos</span>
							</button>
						{/if}
						<button
							class="p-2 rounded-lg text-text-secondary hover:text-primary hover:bg-primary/10 transition-colors"
							title="Imprimir orden de reserva"
							aria-label="Imprimir orden de reserva #{r.id}"
							onclick={() => abrirImprimir(r)}
						>
							<Icon name="printer" class="w-4 h-4" />
						</button>
						{#if r.estado === 'Confirmada' || r.estado === 'Pendiente'}
							<button
								class="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-primary border border-primary/30 hover:bg-primary/10 transition-colors"
								title="Crear renta desde esta reserva (precarga el formulario)"
								aria-label="Crear renta desde la reserva #{r.id}"
								onclick={() => crearRentaDesdeReserva(r)}
							>
								<Icon name="plus" class="w-3.5 h-3.5" />
								Crear renta
							</button>
						{/if}
						{#if r.estado !== 'Cancelada' && r.estado !== 'Completada'}
							<button
								class="p-2 rounded-lg text-text-secondary hover:text-primary hover:bg-primary/10 transition-colors"
								title="Asignar o cambiar vehículo"
								aria-label="Asignar vehículo a reserva #{r.id}"
								onclick={() => abrirAsignarVehiculo(r)}
							>
								<Icon name="car" class="w-4 h-4" />
							</button>
						{/if}
						<button
							class="p-2 rounded-lg text-text-secondary hover:text-primary hover:bg-primary/10 transition-colors"
							title="Editar"
							aria-label="Editar reserva #{r.id}"
							onclick={() => abrirEditar(r)}
						>
							<Icon name="pencil" class="w-4 h-4" />
						</button>
						{#if r.estado !== 'Cancelada' && r.estado !== 'Completada'}
							<button
								class="p-2 rounded-lg text-text-secondary hover:text-alerta hover:bg-alerta/10 transition-colors"
								title="Cancelar reserva"
								aria-label="Cancelar reserva #{r.id}"
								onclick={() => {
									cancelarId = r.id;
									cancelarNombre = r.nombreCliente;
								}}
							>
								<Icon name="x" class="w-4 h-4" />
							</button>
						{/if}
						{#if puedeEliminar}
							<button
								class="p-2 rounded-lg text-text-secondary hover:text-peligro hover:bg-peligro/10 transition-colors"
								title="Eliminar"
								aria-label="Eliminar reserva #{r.id}"
								onclick={() => (eliminarId = r.id)}
							>
								<Icon name="trash" class="w-4 h-4" />
							</button>
						{/if}
					</div>
				{:else}
					<span>{String(item[col.key] ?? '—')}</span>
				{/if}
			{/snippet}
		</DataTable>
	{/if}
</div>

<!-- Modal crear/editar -->
<Modal
	open={modalOpen}
	title={editando ? `Editar reserva #${editandoId}` : 'Nueva reserva'}
	subtitle={editando
		? 'Modifica los datos y guarda los cambios.'
		: 'Registra una reserva para un cliente.'}
	onClose={() => (modalOpen = false)}
	width="max-w-6xl"
	fullHeight
	rawBody
>
	{#snippet children()}
		<div class="flex grow min-h-0">
			<!-- ── Panel izquierdo: campos (scrollable si es necesario) ── -->
			<div class="flex-1 min-w-0 overflow-y-auto din-scroll px-5 py-4">
				{#if formError}
					<div
						class="mb-4 rounded-lg bg-peligro/10 border border-peligro/30 px-3 py-2.5 text-sm text-peligro"
						role="alert"
					>
						{formError}
					</div>
				{/if}

				<!-- ── 1. Cliente ── -->
				<div class="flex items-center gap-2 mb-2.5">
					<span
						class="w-5 h-5 rounded-md bg-primary/10 text-primary flex items-center justify-center text-[11px] font-bold"
						>1</span
					>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						class="w-3.5 h-3.5 text-primary"
						fill="none"
						viewBox="0 0 24 24"
						stroke="currentColor"
						stroke-width="2"
						><path
							stroke-linecap="round"
							stroke-linejoin="round"
							d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"
						/></svg
					>
					<h3 class="text-[11px] font-bold uppercase tracking-wider text-primary">Cliente</h3>
				</div>
				<div class="grid grid-cols-2 gap-x-3 mb-3">
					<div class="col-span-2">
						<div class="flex items-end gap-2">
							<SearchSelect
								class="grow"
								label="Cliente registrado"
								hint="Opcional: busca por nombre o número de documento; se autocompleta el resto."
								dense
								value={form.idCliente === null ? '' : String(form.idCliente)}
								opciones={opcionesClientes}
								onchange={onClienteChange}
								placeholder="Buscar por nombre o documento…"
								vacioLabel="— Sin cliente registrado —"
							/>
							<button
								type="button"
								class="mb-3 shrink-0 inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold border border-primary text-primary hover:bg-primary hover:text-white transition-colors"
								onclick={() => (clienteModalOpen = true)}
								title="Crear nuevo cliente"
							>
								<svg
									xmlns="http://www.w3.org/2000/svg"
									class="w-3.5 h-3.5"
									fill="none"
									viewBox="0 0 24 24"
									stroke="currentColor"
									stroke-width="2"
									><path
										stroke-linecap="round"
										stroke-linejoin="round"
										d="M12 4.5v15m7.5-7.5h-15"
									/></svg
								>
								<span class="hidden xl:inline">Nuevo</span>
							</button>
						</div>
					</div>
					<FormField label="Nombre del cliente" required dense>
						<input
							class="input"
							placeholder="Nombre para la reserva"
							bind:value={form.nombreCliente}
							maxlength="200"
						/>
					</FormField>
					<FormField label="Nacionalidad" dense>
						<input
							class="input"
							placeholder="Ej: Colombiana"
							bind:value={form.nacionalidad}
							maxlength="80"
						/>
					</FormField>
				</div>

				<!-- ── 2. Vehículo (General o por Placa) ── -->
				<div class="flex items-center justify-between mb-2.5 mt-2">
					<div class="flex items-center gap-2">
						<span
							class="w-5 h-5 rounded-md bg-primary/10 text-primary flex items-center justify-center text-[11px] font-bold"
							>2</span
						>
						<Icon name="car" class="w-3.5 h-3.5 text-primary" />
						<h3 class="text-[11px] font-bold uppercase tracking-wider text-primary">
							Vehículo (General o por Placa Específica)
						</h3>
					</div>
					<span class="text-[11px] text-text-secondary">
						{form.placaAsignada ? 'Placa específica vinculada' : 'Reserva general por categoría'}
					</span>
				</div>

				<div class="p-3 rounded-xl border border-border/70 bg-surface-alt/40 space-y-3 mb-3">
					<div class="grid grid-cols-1 md:grid-cols-2 gap-3">
						<!-- Categoría general -->
						<div>
							<FormField
								label="Categoría o Gama general"
								hint="Auto Económico, Automático, Camioneta, etc."
								dense
							>
								<div class="relative">
									<input
										class="input"
										type="text"
										list="lista-categorias-reserva"
										placeholder="Ej: Auto Económico, Automático..."
										bind:value={form.categoriaVehiculo}
									/>
									<datalist id="lista-categorias-reserva">
										{#each categoriasDisponibles as cat}
											<option value={cat}>{cat}</option>
										{/each}
									</datalist>
								</div>
							</FormField>

							<!-- Chips de categorías rápidas -->
							<div class="flex flex-wrap gap-1 mt-1.5">
								{#each CATEGORIAS_FRECUENTES.slice(0, 6) as chip}
									<button
										type="button"
										class="text-[10px] px-2 py-0.5 rounded-full border transition-all cursor-pointer {form.categoriaVehiculo ===
										chip
											? 'bg-primary text-white border-primary shadow-xs font-semibold'
											: 'bg-surface text-text-secondary border-border hover:border-primary/40 hover:text-primary'}"
										onclick={() => (form.categoriaVehiculo = chip)}
									>
										{chip}
									</button>
								{/each}
							</div>
						</div>

						<!-- Placa asignada -->
						<div>
							<SearchSelect
								label="Placa asignada (Opcional)"
								hint="Seleccione un auto o deje vacío para reserva general"
								dense
								value={form.placaAsignada ?? ''}
								opciones={opcionesAutos}
								onchange={onAutoChange}
								placeholder="Buscar placa, marca o modelo…"
								vacioLabel="— Sin asignar (Reserva general) —"
							/>
						</div>
					</div>

					<!-- Tarjeta resumen del vehículo seleccionado o aviso general -->
					{#if autoSeleccionado}
						<div
							class="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-primary/5 border border-primary/20 text-xs"
						>
							<div class="flex items-center gap-2.5 min-w-0">
								<span
									class="px-2 py-1 rounded-md bg-primary text-white font-mono font-bold tracking-wider text-xs shadow-xs"
								>
									{autoSeleccionado.placa}
								</span>
								<div class="truncate">
									<p class="font-semibold text-text-primary">
										{autoSeleccionado.marca}
										{autoSeleccionado.modelo}
										{#if autoSeleccionado.version}
											<span class="text-text-secondary font-normal"
												>({autoSeleccionado.version})</span
											>
										{/if}
									</p>
									<p class="text-[11px] text-text-secondary">
										{autoSeleccionado.tipo} · Transmisión {autoSeleccionado.transmision || 'N/A'} · Color
										{autoSeleccionado.color || 'N/A'}
										· {autoSeleccionado.kilometraje.toLocaleString('es-CO')} km
									</p>
								</div>
							</div>
							<div class="flex items-center gap-2 shrink-0">
								<span
									class="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold border {autoSeleccionado.estado ===
									'Disponible'
										? 'bg-estado-activo/10 text-estado-activo border-estado-activo/30'
										: 'bg-alerta/10 text-alerta border-alerta/30'}"
								>
									{autoSeleccionado.estado}
								</span>
								<button
									type="button"
									class="px-2 py-1 rounded text-[11px] text-peligro hover:bg-peligro/10 transition-colors cursor-pointer"
									onclick={() => onAutoChange('')}
									title="Desvincular placa y mantener reserva general"
								>
									Desvincular placa
								</button>
							</div>
						</div>
					{:else}
						<div
							class="flex items-center gap-2 px-3 py-2 rounded-lg bg-surface border border-dashed border-border text-[11px] text-text-secondary"
						>
							<Icon name="car" class="w-4 h-4 text-primary shrink-0" />
							<span>
								<strong>Reserva General:</strong> El cliente reservará bajo la categoría
								<span class="text-primary font-semibold"
									>"{form.categoriaVehiculo || 'General'}"</span
								>. El vehículo específico podrá asignarse más adelante en mostrador.
							</span>
						</div>
					{/if}
				</div>

				<!-- ── 3. Itinerario ── -->
				<div class="flex items-center gap-2 mb-2.5 mt-2">
					<span
						class="w-5 h-5 rounded-md bg-primary/10 text-primary flex items-center justify-center text-[11px] font-bold"
						>3</span
					>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						class="w-3.5 h-3.5 text-primary"
						fill="none"
						viewBox="0 0 24 24"
						stroke="currentColor"
						stroke-width="2"
						><path
							stroke-linecap="round"
							stroke-linejoin="round"
							d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5"
						/></svg
					>
					<h3 class="text-[11px] font-bold uppercase tracking-wider text-primary">Itinerario</h3>
				</div>
				<div class="grid grid-cols-2 gap-x-3 mb-3">
					<FormField label="Fecha de recogida" required dense>
						<input
							class="input"
							type="date"
							bind:value={form.fechaRecogida}
							onchange={recalcularDias}
						/>
					</FormField>
					<FormField label="Hora de recogida" dense>
						<input
							class="input"
							type="time"
							bind:value={form.horaRecogida}
							onchange={recalcularDias}
						/>
					</FormField>
					<FormField label="Lugar de recogida" dense>
						<input
							class="input"
							placeholder="Ej: Aeropuerto, oficina..."
							bind:value={form.ubicacionRecogida}
							maxlength="200"
						/>
					</FormField>
					<FormField label="Lugar de retorno" dense>
						<input
							class="input"
							placeholder="Ej: Aeropuerto, oficina..."
							bind:value={form.ubicacionRetorno}
							maxlength="200"
						/>
					</FormField>
					<FormField label="Fecha de retorno" required dense>
						<input
							class="input"
							type="date"
							bind:value={form.fechaRetorno}
							onchange={recalcularDias}
						/>
					</FormField>
					<FormField label="Hora de retorno" dense>
						<input
							class="input"
							type="time"
							bind:value={form.horaRetorno}
							onchange={recalcularDias}
						/>
					</FormField>
				</div>

				<!-- ── 4. Tarifas y totales ── -->
				<div class="flex items-center gap-2 mb-2.5 mt-2">
					<span
						class="w-5 h-5 rounded-md bg-primary/10 text-primary flex items-center justify-center text-[11px] font-bold"
						>4</span
					>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						class="w-3.5 h-3.5 text-primary"
						fill="none"
						viewBox="0 0 24 24"
						stroke="currentColor"
						stroke-width="2"
						><path
							stroke-linecap="round"
							stroke-linejoin="round"
							d="M2.25 18.75a60.07 60.07 0 0115.797 2.101c.727.198 1.453-.342 1.453-1.096V18.75M3.75 4.5v.75A.75.75 0 013 6h-.75m0 0v-.375c0-.621.504-1.125 1.125-1.125H20.25M2.25 6v9m18-10.5v.75c0 .414.336.75.75.75h.75m-1.5-1.5h.375c.621 0 1.125.504 1.125 1.125v9.75c0 .621-.504 1.125-1.125 1.125h-.375m1.5-1.5H21a.75.75 0 00-.75.75v.75m0 0H3.75m0 0h-.375a1.125 1.125 0 01-1.125-1.125V15m1.5 1.5v-.75A.75.75 0 003 15h-.75M15 10.5a3 3 0 11-6 0 3 3 0 016 0zm3 0h.008v.008H18V10.5zm-12 0h.008v.008H6V10.5z"
						/></svg
					>
					<h3 class="text-[11px] font-bold uppercase tracking-wider text-primary">
						Tarifas y totales
					</h3>
				</div>
				<div class="grid grid-cols-2 gap-x-3 mb-3">
					<FormField label="Valor por día" hint="COP" dense>
						<input
							class="input"
							inputmode="decimal"
							placeholder="150000"
							bind:value={form.valorDia}
						/>
					</FormField>
					<FormField label="Valor hora adicional" hint="COP" dense>
						<input
							class="input"
							inputmode="decimal"
							placeholder="10000"
							bind:value={form.valorHoraAdic}
						/>
					</FormField>
					<FormField label="Costo lavado" hint="COP" dense>
						<input
							class="input"
							inputmode="decimal"
							placeholder="0"
							bind:value={form.costoLavado}
						/>
					</FormField>
					<FormField label="Días calculados" hint="Auto desde fechas" dense>
						<input class="input" type="number" min="0" step="1" bind:value={form.diasCalculados} />
					</FormField>
					<FormField label="Horas extras" dense>
						<input class="input" type="number" min="0" step="1" bind:value={form.horasExtras} />
					</FormField>
					<FormField label="Abono" hint="COP" dense>
						<input class="input" inputmode="decimal" placeholder="100000" bind:value={form.abono} />
					</FormField>
					<FormField label="Estado" dense>
						<select class="input" bind:value={form.estado}>
							{#each lists?.estadosReserva ?? ['Pendiente', 'Confirmada', 'Cancelada', 'Completada'] as e}
								<option value={e}>{e}</option>
							{/each}
						</select>
					</FormField>
				</div>
			</div>

			<!-- ── Panel derecho: resumen + observaciones + acciones (sticky) ── -->
			<div class="w-72 xl:w-80 shrink-0 border-l border-border bg-alt-row/40 flex flex-col">
				<!-- Resumen en vivo (siempre visible) -->
				<div class="px-4 py-3 border-b border-border">
					<div class="flex items-center gap-2 mb-2.5">
						<svg
							xmlns="http://www.w3.org/2000/svg"
							class="w-3.5 h-3.5 text-primary"
							fill="none"
							viewBox="0 0 24 24"
							stroke="currentColor"
							stroke-width="2"
							><path
								stroke-linecap="round"
								stroke-linejoin="round"
								d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z"
							/></svg
						>
						<h3 class="text-[11px] font-bold uppercase tracking-wider text-primary">
							Resumen en vivo
						</h3>
					</div>
					<!-- Total destacado -->
					<div
						class="rounded-lg bg-linear-to-br from-primary to-primary-hover px-3 py-2.5 text-white mb-2"
					>
						<p class="text-[10px] uppercase tracking-wide opacity-80 font-semibold">
							Total estimado
						</p>
						<p class="text-xl font-black tabular-nums leading-tight">{formatCOP(totalCalc)}</p>
						<p class="text-[10px] opacity-80 mt-0.5">
							{form.diasCalculados} día{form.diasCalculados === 1 ? '' : 's'}{form.horasExtras > 0
								? ` + ${form.horasExtras}h`
								: ''}
						</p>
					</div>
					<!-- Desglose compacto -->
					<div class="space-y-1 text-xs">
						<div class="flex justify-between">
							<span class="text-text-secondary">Abono</span>
							<span class="font-semibold text-text-primary tabular-nums"
								>{formatCOP(form.abono)}</span
							>
						</div>
						<div class="flex justify-between pt-1 border-t border-border">
							<span class="text-text-secondary font-semibold">Saldo</span>
							<span class="font-bold text-exito tabular-nums text-sm">{formatCOP(saldoCalc)}</span>
						</div>
					</div>
				</div>

				<!-- Observaciones -->
				<div class="px-4 py-3 grow flex flex-col min-h-0">
					<span class="label flex items-center gap-1.5">
						<svg
							xmlns="http://www.w3.org/2000/svg"
							class="w-3 h-3"
							fill="none"
							viewBox="0 0 24 24"
							stroke="currentColor"
							stroke-width="2"
							><path
								stroke-linecap="round"
								stroke-linejoin="round"
								d="M15 10.5a3 3 0 11-6 0 3 3 0 016 0z"
							/><path
								stroke-linecap="round"
								stroke-linejoin="round"
								d="M19.5 10.5c0 7.142-7.5 11.25-7.5 11.25S4.5 17.642 4.5 10.5a7.5 7.5 0 1115 0z"
							/></svg
						>
						Observaciones
					</span>
					<textarea
						class="input flex-1 min-h-15 resize-none text-xs"
						placeholder="Aparecen en la orden imprimible…"
						bind:value={form.observaciones}
						maxlength="2000"
					></textarea>
					<p class="text-[10px] text-text-secondary/70 mt-1">
						{(form.observaciones ?? '').length}/2000
					</p>
				</div>

				<!-- Acciones -->
				<div class="px-4 py-3 border-t border-border bg-surface/50 flex flex-col gap-2">
					<button class="btn-primary w-full" onclick={guardar} disabled={guardando}>
						{#if guardando}
							<svg
								class="animate-spin h-4 w-4"
								xmlns="http://www.w3.org/2000/svg"
								fill="none"
								viewBox="0 0 24 24"
								><circle
									class="opacity-25"
									cx="12"
									cy="12"
									r="10"
									stroke="currentColor"
									stroke-width="4"
								></circle><path
									class="opacity-75"
									fill="currentColor"
									d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
								></path></svg
							>
							Guardando...
						{:else}
							<svg
								xmlns="http://www.w3.org/2000/svg"
								class="w-4 h-4"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
								stroke-width="2"
								><path
									stroke-linecap="round"
									stroke-linejoin="round"
									d="M4.5 12.75l6 6 9-13.5"
								/></svg
							>
							{editando ? 'Guardar cambios' : 'Crear reserva'}
						{/if}
					</button>
					<button class="btn-ghost w-full" onclick={() => (modalOpen = false)} disabled={guardando}
						>Cancelar</button
					>
				</div>
			</div>
		</div>
	{/snippet}
</Modal>

<!-- Modal orden imprimible -->
<Modal
	open={imprimirReserva !== null}
	title={imprimirReserva ? `Orden de reserva #${String(imprimirReserva.id).padStart(4, '0')}` : ''}
	subtitle="Vista previa del documento. Al imprimir solo se muestra la orden."
	onClose={cerrarImpresion}
	width="max-w-3xl"
>
	{#snippet children()}
		{#if imprimirReserva}
			<AvisoImpresion />
			<OrdenReserva reserva={imprimirReserva} />
		{/if}
	{/snippet}

	{#snippet footer()}
		<button class="btn-ghost print-hidden" onclick={cerrarImpresion}>Cerrar</button>
		<button class="btn-primary print-hidden" onclick={imprimir}>
			<svg
				xmlns="http://www.w3.org/2000/svg"
				class="w-4 h-4"
				fill="none"
				viewBox="0 0 24 24"
				stroke="currentColor"
				stroke-width="2"
				><path
					stroke-linecap="round"
					stroke-linejoin="round"
					d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5z"
				/></svg
			>
			Imprimir orden
		</button>
	{/snippet}
</Modal>

<!-- Modal Asignación Rápida de Vehículo -->
<Modal
	open={asignarModalOpen}
	title={`Asignar vehículo a Reserva #${asignarReserva?.id ?? ''}`}
	subtitle={`Cliente: ${asignarReserva?.nombreCliente ?? ''} · Recogida: ${formatDate(asignarReserva?.fechaRecogida ?? '')}`}
	onClose={() => (asignarModalOpen = false)}
	width="max-w-xl"
>
	{#snippet children()}
		<div class="space-y-4 py-1">
			{#if asignarError}
				<div
					class="rounded-lg bg-peligro/10 border border-peligro/30 px-3 py-2 text-sm text-peligro"
					role="alert"
				>
					{asignarError}
				</div>
			{/if}

			<div class="rounded-xl border border-border p-3.5 bg-surface-alt/30 space-y-3">
				<!-- Modo 1: Categoría o Gama general -->
				<div>
					<FormField
						label="Categoría o Gama general"
						hint="Auto Económico, Automático, Camioneta, etc."
						dense
					>
						<div class="relative">
							<input
								class="input"
								type="text"
								list="lista-categorias-reserva-modal"
								placeholder="Ej: Auto Económico, Automático..."
								bind:value={asignarCategoria}
							/>
							<datalist id="lista-categorias-reserva-modal">
								{#each categoriasDisponibles as cat}
									<option value={cat}>{cat}</option>
								{/each}
							</datalist>
						</div>
					</FormField>
					<div class="flex flex-wrap gap-1 mt-1.5">
						{#each CATEGORIAS_FRECUENTES.slice(0, 6) as chip}
							<button
								type="button"
								class="text-[10px] px-2 py-0.5 rounded-full border transition-all cursor-pointer {asignarCategoria ===
								chip
									? 'bg-primary text-white border-primary font-semibold'
									: 'bg-surface text-text-secondary border-border hover:border-primary/40 hover:text-primary'}"
								onclick={() => (asignarCategoria = chip)}
							>
								{chip}
							</button>
						{/each}
					</div>
				</div>

				<!-- Modo 2: Vehículo específico de la flota -->
				<div>
					<SearchSelect
						label="Vehículo específico (Placa)"
						hint="Seleccione un auto o deje vacío para reserva general"
						dense
						value={asignarPlaca}
						opciones={opcionesAutos}
						onchange={onAsignarAutoChange}
						placeholder="Buscar por placa, marca o modelo..."
						vacioLabel="— Sin asignar (Reserva general) —"
					/>
				</div>

				{#if autoAsignarSeleccionado}
					<div
						class="flex items-center justify-between gap-3 p-3 rounded-lg bg-primary/5 border border-primary/20 text-xs mt-2"
					>
						<div class="min-w-0">
							<div class="flex items-center gap-2">
								<span class="px-2 py-0.5 rounded bg-primary text-white font-mono font-bold text-xs">
									{autoAsignarSeleccionado.placa}
								</span>
								<span class="font-bold text-text-primary truncate">
									{autoAsignarSeleccionado.marca}
									{autoAsignarSeleccionado.modelo}
								</span>
								<span
									class="inline-flex items-center px-1.5 py-0.2 rounded text-[10px] font-semibold border {autoAsignarSeleccionado.estado ===
									'Disponible'
										? 'bg-estado-activo/10 text-estado-activo border-estado-activo/30'
										: 'bg-alerta/10 text-alerta border-alerta/30'}"
								>
									{autoAsignarSeleccionado.estado}
								</span>
							</div>
							<p class="text-[11px] text-text-secondary mt-1">
								{autoAsignarSeleccionado.tipo} · Transmisión {autoAsignarSeleccionado.transmision ||
									'N/A'} · Color {autoAsignarSeleccionado.color || 'N/A'}
								· {autoAsignarSeleccionado.kilometraje.toLocaleString('es-CO')} km
							</p>
						</div>
						<button
							type="button"
							class="text-xs text-peligro hover:underline cursor-pointer shrink-0"
							onclick={() => onAsignarAutoChange('')}
						>
							Quitar placa
						</button>
					</div>
				{:else}
					<div
						class="flex items-center gap-2 px-3 py-2 rounded-lg bg-surface border border-dashed border-border text-[11px] text-text-secondary"
					>
						<Icon name="car" class="w-4 h-4 text-primary shrink-0" />
						<span>
							<strong>Reserva General:</strong> Quedará registrada por categoría
							<span class="text-primary font-semibold">"{asignarCategoria || 'General'}"</span>.
						</span>
					</div>
				{/if}
			</div>

			<div class="flex justify-end gap-2 pt-2">
				<button
					type="button"
					class="btn-secondary"
					onclick={() => (asignarModalOpen = false)}
					disabled={asignandoVehiculo}
				>
					Cancelar
				</button>
				<button
					type="button"
					class="btn-primary"
					onclick={guardarAsignacionVehiculo}
					disabled={asignandoVehiculo}
				>
					{asignandoVehiculo ? 'Guardando…' : 'Guardar asignación'}
				</button>
			</div>
		</div>
	{/snippet}
</Modal>

<!-- Modal cliente embebido: crear un cliente nuevo sin salir del formulario de reserva -->
<ClienteFormModal
	open={clienteModalOpen}
	editando={null}
	{lists}
	{clientes}
	onClose={() => (clienteModalOpen = false)}
	onGuardado={onNuevoClienteGuardado}
/>

<!-- Modal de visualización e impresión de documentos digitalizados (Web) -->
<DocumentosDigitalizadosModal
	open={verDocsOpen}
	codigoReserva={docsReservaCode}
	nombreCliente={docsClienteNombre}
	onClose={() => (verDocsOpen = false)}
/>

<!-- Confirmación de cancelación -->
<ConfirmDialog
	open={cancelarId !== null}
	title="Cancelar reserva"
	message={`¿Seguro que deseas cancelar la reserva de ${cancelarNombre}? Podrás verla con estado «Cancelada».`}
	confirmLabel="Cancelar reserva"
	loading={cancelando}
	onConfirm={confirmarCancelar}
	onCancel={() => (cancelarId = null)}
/>

<!-- Confirmación de eliminación -->
<ConfirmDialog
	open={eliminarId !== null}
	title="Eliminar reserva"
	message="¿Seguro que deseas eliminar esta reserva? Esta acción no se puede deshacer."
	confirmLabel="Eliminar"
	loading={eliminando}
	onConfirm={confirmarEliminar}
	onCancel={() => (eliminarId = null)}
/>
