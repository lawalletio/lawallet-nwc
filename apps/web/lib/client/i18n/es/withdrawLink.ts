import type { withdrawLink as En } from '../en/withdrawLink'

export const withdrawLink: typeof En = {
  pageTitle: 'Reclamá tus sats',
  eyebrow: 'Alguien te envió sats',
  sats: 'sats',
  expiresIn: 'Vence en',
  loadFailed: 'No pudimos cargar este link.',
  retry: 'Reintentar',
  methods: {
    wallet: 'LaWallet',
    paste: 'Dirección o factura',
    nfc: 'NFC',
    external: 'Otra billetera'
  },
  wallet: {
    intro: 'Ingresá o creá una billetera gratis para recibir estos sats.',
    introNoPasskey:
      'Este navegador no puede crear una passkey. Seguí con una clave Nostr o abrí esta página en Safari o Chrome.',
    working: 'Ingresando…',
    create: 'Crear y reclamar',
    receiveInto: 'Recibir en',
    primary: 'Principal',
    noWallet: 'Te creamos una billetera al reclamar.',
    claim: (sats: string) => `Reclamar ${sats} sats`,
    loadingWallets: 'Cargando tus billeteras…',
    newKeyBody:
      'Guárdala en un lugar seguro. Es la única forma de volver a tu billetera y a estos sats.'
  },
  paste: {
    label: 'Lightning address o factura',
    placeholder: 'vos@billetera.com o lnbc…',
    hint: (sats: string) =>
      `La factura debe ser por exactamente ${sats} sats. Con una dirección se genera sola.`,
    claim: 'Reclamar',
    scan: 'Escanear un QR',
    unsupported:
      'Pegá una Lightning address (nombre@dominio) o una factura Lightning.',
    payingLink:
      'Ese link paga, no recibe. Pegá una Lightning address o factura para recibir.'
  },
  nfc: {
    intro:
      'Acercá un tag o sticker NFC que tenga tu Lightning address o factura.',
    start: 'Empezar a escanear',
    scanning: 'Acercá el tag a la parte de atrás del teléfono…',
    cancel: 'Cancelar',
    cardPays:
      'Esa tarjeta paga, no puede recibir. Acercá un tag con tu Lightning address.',
    nothing: 'Ese tag no tiene una Lightning address ni una factura.',
    denied:
      'El permiso de NFC está bloqueado. Habilitalo en el navegador o pegá una dirección.',
    unsupported: 'NFC no está disponible en este dispositivo.',
    failed: 'No pudimos leer el tag. Reintentá o pegá una dirección.',
    found: (value: string) => `Encontramos ${value}`
  },
  external: {
    intro:
      'Escaneá con cualquier billetera Lightning compatible con LNURL-withdraw. Esta página se actualiza cuando se envían los sats.',
    open: 'Abrir en billetera'
  },
  claiming: 'Enviando tus sats…',
  pending: {
    title: 'El pago todavía no está confirmado',
    body: 'Suele tardar segundos, pero puede tardar un día o más. No tenés que hacer nada: la página se actualiza sola, y podés cerrarla.'
  },
  paid: {
    title: 'Sats recibidos.',
    body: (sats: string) => `${sats} sats van camino a tu billetera.`,
    openWallet: 'Abrir billetera'
  },
  claimed: {
    title: 'Ya fue reclamado',
    body: 'Estos sats ya fueron reclamados. Cada link funciona una sola vez.'
  },
  justClaimed: {
    title: 'Ya fue reclamado',
    body: 'Estos sats se acaban de reclamar. Si fuiste vos, están en la billetera que elegiste.'
  },
  expired: {
    title: 'Este link venció',
    body: 'No se reclamó a tiempo. Pedile uno nuevo a quien te lo envió.'
  },
  revoked: {
    title: 'Link cancelado',
    body: 'Quien lo envió recuperó los sats antes de que alguien los reclamara.'
  },
  notFound: {
    title: 'Link no encontrado',
    body: 'Revisá el link o pedí uno nuevo a quien te lo envió.'
  },
  errors: {
    INVALID_INVOICE: 'Esa factura no es válida.',
    WRONG_AMOUNT: (sats: string) =>
      `La factura debe ser por exactamente ${sats} sats.`,
    WRONG_NETWORK: 'Esa factura es de otra red de Bitcoin.',
    INVOICE_EXPIRED: 'Esa factura venció. Generá una nueva.',
    INVOICE_ALREADY_USED: 'Esa factura ya fue usada. Creá una nueva.',
    SAME_WALLET: 'Elegí otra billetera: esta es la que paga el link.',
    DESTINATION_FAILED:
      'No pudimos obtener una factura de esa dirección. Revisala y reintentá.',
    UNAVAILABLE:
      'Este link no se puede pagar ahora. No se envió nada. Reintentá más tarde.',
    RATE_LIMITED: 'Demasiados intentos. Esperá un minuto y reintentá.',
    generic: 'Algo salió mal. No se envió nada. Reintentá.',
    unknownOutcome:
      'Se perdió la respuesta a tu reclamo, así que todavía no sabemos si se completó. Esta página sigue verificando.',
    notClaimed: 'Tu reclamo no se completó. No se envió nada. Reintentá.'
  }
}
