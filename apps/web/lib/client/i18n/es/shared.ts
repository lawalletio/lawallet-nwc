import type { shared as En } from '../en/shared'

export const shared: typeof En = {
  goBack: 'Volver',
  offlineMode: 'Modo sin conexión',
  nav: {
    label: 'Acciones de la billetera',
    home: 'Inicio',
    settings: 'Ajustes',
    scan: 'Escanear QR'
  },
  balance: {
    unavailable: 'No disponible',
    loading: 'Cargando saldo'
  },
  tx: {
    received: 'Recibido',
    sent: 'Enviado',
    justNow: 'Ahora',
    minutesAgo: (n: number) => `hace ${n} min`,
    hoursAgo: (n: number) => `hace ${n} h`,
    daysAgo: (n: number) => `hace ${n} d`
  },
  pagination: {
    label: (label: string) => `Paginación de ${label}`,
    page: (n: number) => `Página ${n}`,
    previous: 'Anterior',
    next: 'Siguiente',
    previousPage: (label: string) => `Página anterior de ${label}`,
    nextPage: (label: string) => `Página siguiente de ${label}`
  },
  relay: {
    badge: 'Error del relay: toca para ver detalles',
    offline: 'Sin conexión',
    title: 'Relay de la billetera no disponible',
    generic:
      'Falló la última solicitud al relay de la billetera. La billetera seguirá reintentando en segundo plano.',
    timeout:
      'El relay de la billetera no respondió a tiempo. Revisa el dispositivo donde está tu billetera o tu conexión a internet.',
    unreachable:
      'No se pudo conectar con el relay de la billetera. Revisa tu conexión a internet e inténtalo de nuevo.'
  },
  unresolvedPayment: {
    title: (sats: string) => `Un pago de ${sats} sats está sin confirmar`,
    body: 'Todavía puede completarse. Compruébalo, o búscalo en el historial de tu propia billetera, antes de volver a pagar.',
    check: 'Comprobar el pago',
    checking: 'Comprobando…',
    payAgain: 'Pagar de nuevo',
    confirmTitle: '¿Pagar por segunda vez?',
    confirmBody: (sats: string) =>
      `El pago anterior de ${sats} sats todavía puede completarse. En ese caso habrás pagado dos veces, y un pago por Lightning no se puede deshacer.`,
    dismiss: 'Ya lo comprobé, no se pagó',
    dismissTitle: '¿No se pagó?',
    dismissBody: (sats: string) =>
      `Busca el pago de ${sats} sats en el historial de la billetera que lo envió. Si aparece ahí o sigue pendiente y vuelves a pagar, habrás pagado dos veces.`,
    cancel: 'Cancelar',
    paid: 'Ese pago sí se completó.',
    notPaid: 'Ese pago no se completó. Ya puedes pagar.'
  },
  receipt: {
    shareTitle: 'Comprobante de pago',
    copied: 'Comprobante copiado',
    shareFailed: 'No se pudo compartir el comprobante',
    pending: 'Pendiente',
    failed: 'Fallido',
    settled: 'Completado',
    unavailable: 'No disponible',
    proofTitle: 'Prueba de pago',
    proofHint: 'Muéstralos o cópialos solo cuando necesites un comprobante.',
    notProvided: 'No proporcionado por la billetera',
    show: (label: string) => `Mostrar ${label.toLowerCase()}`,
    hide: (label: string) => `Ocultar ${label.toLowerCase()}`,
    viewActivity: 'Ver actividad',
    text: {
      title: 'Comprobante de pago de LaWallet',
      status: 'Estado',
      amount: 'Monto',
      fee: 'Comisión',
      to: 'Para',
      destination: 'Destino',
      note: 'Nota',
      time: 'Hora',
      paymentHash: 'Hash del pago',
      preimage: 'Preimagen'
    }
  },
  qr: {
    copyFailed: 'No se pudo copiar'
  },
  forwarding: {
    busy: 'Reenvío del pago en curso',
    statuses: {
      COMPLETED: 'Completado',
      SUCCEEDED: 'Exitoso',
      PAID: 'Pagado',
      SETTLED: 'Liquidado',
      RETAINED: 'Retenido',
      BLOCKED: 'Bloqueado',
      REJECTED: 'Rechazado',
      EXPIRED: 'Vencido',
      FAILED: 'Fallido',
      RECEIVED: 'Recibido',
      FORWARDING: 'Reenviando',
      AWAITING_FORWARDING: 'Esperando reenvío',
      PARTIAL: 'Parcial',
      PENDING: 'Pendiente',
      READY: 'Listo',
      UNKNOWN: 'Desconocido'
    }
  },
  protocol: {
    notChecked: 'Sin verificar',
    supported: 'Compatible',
    notSupported: 'No compatible',
    onThisAddress: 'En esta dirección',
    useCases: 'Qué permite',
    specification: 'Especificación',
    openDetails: (label: string, state: string) =>
      `${label} — ${state}. Abrir detalles`,
    clickForDetails: 'haz clic para ver detalles'
  },
  keypad: {
    label: 'Teclado de monto',
    deleteLast: 'Borrar último dígito',
    enter: (key: string) => `Ingresar ${key}`
  },
  currencyToggle: 'Moneda de visualización',
  addressInput: {
    options: 'Opciones de dirección Lightning',
    saved: 'Guardadas',
    suggestions: 'Sugerencias',
    change: 'Cambiar'
  }
}
