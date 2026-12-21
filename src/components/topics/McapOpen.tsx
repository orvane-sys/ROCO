import { useRef } from 'react'
import { FolderOpen } from 'lucide-react'
import { RECORDING_ACCEPT } from '../StartScreen'

/** The recording picker inside the workbench. */
export function McapOpen({ onFile, label = 'Open a recording' }: { onFile: (file: File) => void; label?: string }) {
  const input = useRef<HTMLInputElement | null>(null)
  return (
    <>
      <button
        type="button"
        onClick={() => input.current?.click()}
        className="inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot"
      >
        <FolderOpen className="w-4 h-4" aria-hidden="true" />
        {label}
      </button>
      <input
        ref={input}
        type="file"
        accept={RECORDING_ACCEPT}
        tabIndex={-1}
        aria-label="MCAP recording file"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (f) onFile(f)
        }}
      />
    </>
  )
}
