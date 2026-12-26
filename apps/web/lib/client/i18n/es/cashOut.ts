import type { cashOut as En } from '../en/cashOut'

export const cashOut: typeof En = {
  title: 'Retirar a banco',
  homeCta: 'Retirar a una cuenta bancaria (ARS)',
  amountLabel: 'Monto en pesos',
  amountPlaceholder: '10000',
  amountUnclear:
    'No queda claro qué monto es. Escribilo como 20000 o 20.000,50.',
  destinationLabel: 'CBU, CVU o alias',
  destinationPlaceholder: 'mi.alias.mp o 22 dígitos',
  destinationInvalid:
    'Ingresá un CBU/CVU de 22 dígitos o un alias de 6 a 20 caracteres',
  holderLabel: 'Titular de la cuenta',
  lookingUp: 'Buscando la cuenta…',
  notFound: 'No encontramos esa cuenta',
  bank: (bank: string) => `Banco: ${bank}`,
  providerLabel: 'Proveedor',
  quoting: 'Cotizando…',
  noProviders: 'No hay proveedores de retiro disponibles ahora.',
  quoteSats: (sats: string) => `${sats} sats`,
  minimum: (ars: string) => `Mínimo ${ars}`,
  needsCbu: 'Requiere CBU/CVU',
  unavailable: 'No disponible',
  continue: 'Continuar',
  creating: 'Preparando la orden…',
  youPay: 'Pagás',
  theyReceive: 'Recibe',
  to: 'A',
  via: 'Vía',
  pay: (sats: string) => `Pagar ${sats} sats`,
  paying: 'Pagando…',
  noWallet: 'Conectá una billetera para retirar.',
  paymentFailed: 'El pago falló',
  proofPending:
    'Ya pagaste esta orden, pero el pago todavía no figura en ella. Comprobá el pago para enviar la prueba desde tu billetera.',
  proofMissing: 'Tu billetera no respondió con la prueba del pago',
  proofFailed: 'No se pudo enviar la prueba del pago',
  createFailed: 'No pudimos crear la orden',
  status: {
    PENDING: 'Transferencia en curso',
    COMPLETED: 'Pesos enviados',
    FAILED: 'La transferencia falló',
    EXPIRED: 'Orden vencida',
    CANCELED: 'Orden cancelada'
  },
  pendingBody:
    'Tus sats se enviaron. La transferencia suele acreditarse en minutos.',
  completedBody: 'La transferencia bancaria se completó.',
  failedBody:
    'El proveedor informó un error. Contactá al admin de la comunidad con el id de orden de abajo.',
  expiredBody:
    'La orden se cerró y no vimos ningún pago. Si la pagaste, contactá al admin de la comunidad con el id de orden de abajo.',
  closedBody:
    'Vimos tu pago, pero el proveedor no confirmó la transferencia. Contactá al admin de la comunidad con el id de orden de abajo.',
  uncheckedBody:
    'No pudimos comprobar si esta orden se pagó. Si la pagaste, contactá al admin de la comunidad con el id de orden de abajo.',
  depositBody:
    'Esta orden está cerrada, pero vimos un depósito. Contactá al admin de la comunidad con el id de orden de abajo.',
  orderExpired:
    'La orden venció. Pedí una nueva para pagar a la cotización actual.',
  newOrder: 'Nueva orden',
  reviewTitle: 'Transferencia en revisión',
  orderId: 'Id de orden',
  onchain: {
    payWith: 'Pagar con',
    lightning: 'Lightning',
    onchain: 'Onchain',
    payjoin: 'Usar payjoin',
    payjoinHint:
      'Bull Bitcoin suma una entrada propia a tu transacción, lo que rompe las suposiciones habituales del análisis de cadena. Las billeteras sin payjoin envían normalmente.',
    sendExactly: 'Enviá exactamente este monto a la dirección de abajo.',
    address: 'Dirección',
    amount: 'Monto',
    scanHint:
      'Escaneá con cualquier billetera Bitcoin. Esta pantalla se actualiza cuando Bull Bitcoin ve la transacción.',
    payjoinOn: 'Payjoin activado',
    usdt: 'USDT',
    usdtNetwork: 'Red',
    usdtWarning: (network: string) =>
      `Enviá solo USDT por ${network}: otros tokens o redes se pierden. Wapu transfiere los pesos apenas llegan.`,
    usdtWatching: (network: string) => `Esperando tu depósito en ${network}…`,
    usdtDetected: (amount: string, confirmations: number) =>
      `${amount} USDT recibidos · ${confirmations} confirmaci${confirmations === 1 ? 'ón' : 'ones'}`,
    usdtShort: (missing: string) =>
      `Faltan ${missing} USDT: enviá el resto a la misma dirección.`,
    usdtConfirming: 'Esperando que Wapu lo confirme…',
    viewTx: 'Ver transacción'
  },
  bullOnly: 'Solo Lightning',
  wapuOnly: 'Sin USDT',
  quoteUsdt: (usdt: string) => `${usdt} USDT`,
  pendingBodyUsdt:
    'Wapu recibió tus USDT. La transferencia bancaria suele llegar en minutos.',
  sendBefore: (when: string) => `Enviá antes de las ${when}`,
  waitingTx: 'Esperando tu transacción…',
  receipt: 'Ver comprobante',
  done: 'Listo'
}
