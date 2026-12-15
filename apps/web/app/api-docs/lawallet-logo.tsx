// The vendored logotype, as a file: the logo is never redrawn or recoloured.
export function LawalletLogo({ height = 24 }: { height?: number }) {
  return (
    <img
      src="/logos/lawallet.svg"
      alt="LaWallet"
      height={height}
      style={{ height, width: 'auto' }}
      className="block shrink-0"
    />
  )
}
