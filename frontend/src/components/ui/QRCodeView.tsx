import { useMemo } from 'react'
import { generateQRCodeMatrix } from '@/lib/qr'

interface Props {
  text: string
  size?: number
  className?: string
}

export function QRCodeView({ text, size = 180, className = '' }: Props) {
  const matrix = useMemo(() => {
    try {
      return generateQRCodeMatrix(text)
    } catch {
      return []
    }
  }, [text])

  const margin = 3
  const count = matrix.length + margin * 2

  return (
    <div
      className={className}
      style={{
        display: 'inline-block',
        padding: 8,
        background: '#ffffff',
        borderRadius: 'var(--r-md)',
        border: '1.5px solid var(--line)',
        lineHeight: 0,
      }}
      // role img: a label on a plain div is not read out (axe aria-prohibited-attr)
      role="img"
      aria-label={`QR Code for ${text}`}
    >
      <svg
        viewBox={`0 0 ${count} ${count}`}
        width={size}
        height={size}
        shapeRendering="crispEdges"
        style={{ display: 'block' }}
      >
        <rect width={count} height={count} fill="#ffffff" />
        {matrix.map((row, r) =>
          row.map((cell, c) =>
            cell ? (
              <rect
                key={`${r}-${c}`}
                x={c + margin}
                y={r + margin}
                width={1}
                height={1}
                fill="#0b0b12"
              />
            ) : null,
          ),
        )}
      </svg>
    </div>
  )
}
