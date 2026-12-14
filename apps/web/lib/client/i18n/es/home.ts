import type { home as En } from '../en/home'

export const home: typeof En = {
  account: 'Cuenta',
  accountWithKey: (short: string) => `Cuenta · ${short}`,
  adminDashboard: 'Panel de administración',
  logOut: 'Cerrar sesión',
  communityLogoAlt: 'Comunidad',
  showBalance: 'Mostrar saldo',
  hideBalance: 'Ocultar saldo',
  yourBalance: 'Tu saldo',
  bonusNote: (sats: string) => `Incluye ${sats} sats por activar tu tarjeta.`,
  dismissBonus: 'Descartar nota del bono de tarjeta',
  receive: 'Recibir',
  send: 'Enviar',
  address: 'Dirección Lightning',
  claimAddress: 'Reclama tu dirección Lightning gratis',
  autoCreateTitle: 'Tu billetera se crea cuando recibes',
  autoCreateBody:
    'No hace falta configurar nada: toca Recibir y crearemos una billetera automáticamente para tu primer pago.',
  noWalletTitle: 'No hay billetera conectada',
  noWalletBody:
    'Conecta una URI de Nostr Wallet Connect para empezar a enviar y recibir.',
  connectWallet: 'Conectar una billetera',
  activityTitle: 'Actividad',
  viewAll: 'Ver todo',
  list: {
    activity: {
      connect: 'Conecta una billetera para ver tu actividad.',
      loading: 'Cargando actividad…',
      error: 'No se pudo cargar la actividad.',
      empty: 'Todavía no hay actividad.'
    }
  },
  nip05Claim: {
    verifiedAs: (address: string) => `Verificado como ${address}`,
    eyebrow: 'Identidad Nostr',
    title: 'Cuéntale a Nostr que esta dirección es tuya.',
    body: (domain: string) =>
      `Publica una declaración firmada para que las apps de Nostr verifiquen tu dirección y te encuentren entre los miembros de ${domain}.`,
    unclaimed: 'Sin declarar',
    verified: 'Declarada',
    whatGetsPublished: 'Qué se publica',
    tagHint:
      'Una etiqueta de identidad NIP-39 en tu clave Nostr. Tus otras cuentas vinculadas no cambian.',
    publish: 'Publicar en Nostr',
    signing: 'Esperando tu firma…',
    publishing: 'Enviando a los relays…',
    notNow: 'Ahora no',
    successTitle: 'Ya estás en el mapa.',
    successBody: (address: string) =>
      `Las apps de Nostr ya pueden verificar que ${address} es tuya.`,
    done: 'Listo',
    failed: 'No se pudo publicar tu declaración'
  },
  install: {
    nativeTitle: 'Instala la billetera',
    nativeBody: 'Agrégala a tu pantalla de inicio para acceder rápido.',
    iosTitle: 'Agrégala a tu pantalla de inicio',
    iosBody:
      'Toca Compartir y luego Agregar a inicio. Puedes seguir usando la billetera de todos modos.',
    install: 'Instalar',
    dismiss: 'Cerrar aviso de instalación'
  }
}
