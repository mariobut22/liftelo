import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import SignatureCanvas from 'react-signature-canvas'
import trimCanvas from '../lib/trimCanvas'
import { useTranslation } from 'react-i18next'

 type SignaturePadHandle = {
  clear: () => void
  getPngDataUrl: () => string | null
  isEmpty: () => boolean
  /** Draws a saved signature (PNG data URL, e.g. from a draft) back onto the pad; it stays editable and clearable and locks nothing. */
  restore: (dataUrl: string) => Promise<void>
 }

 type SignaturePadProps = {
   disabled?: boolean
   label?: string
   clearLabel?: string
   /** called after every stroke / clear with the current signature (PNG data URL) or null (used by the draft autosave) */
   onChange?: (dataUrl: string | null) => void
 }

 const SignaturePad = forwardRef<SignaturePadHandle, SignaturePadProps>(
  ({ disabled, label, clearLabel, onChange }, ref) => {
  const { t } = useTranslation()

  const canvasRef = useRef<SignatureCanvas | null>(null)
  // not React state: the imperative handle must never return a stale value inside a change callback (draft autosave)
  const dataUrlRef = useRef<string | null>(null)
  const setDataUrl = (value: string | null) => {
    dataUrlRef.current = value
  }

  // trimCanvas() resizes/re-assigns the canvas it is given, which resets the 2D context transform (the device-pixel-ratio
  // scale set up by signature_pad). Calling it on the LIVE canvas made every stroke after the first one draw at 1x scale,
  // i.e. smaller and shifted up/left on phones. Always trim a copy.
  const getTrimmedDataUrl = (): string | null => {
    const live = canvasRef.current?.getCanvas()
    if (!live) return null
    const copy = document.createElement('canvas')
    copy.width = live.width
    copy.height = live.height
    copy.getContext('2d')?.drawImage(live, 0, 0)
    return trimCanvas(copy).toDataURL('image/png')
  }

  // react-signature-canvas clears the pad on EVERY window "resize" (clearOnResize). Mobile browsers fire resize when the toolbar
  // collapses/expands, the keyboard opens or the page scrolls, which wiped the signature right after it was drawn. So the library
  // option is off and the pad is only re-fitted when its WIDTH really changed (rotation), keeping what was drawn.
  useEffect(() => {
    let lastWidth = canvasRef.current?.getCanvas().offsetWidth ?? 0
    const onResize = () => {
      const canvas = canvasRef.current?.getCanvas()
      if (!canvas) return
      const width = canvas.offsetWidth
      if (!width || width === lastWidth) return
      lastWidth = width
      const copy = document.createElement('canvas')
      copy.width = canvas.width
      copy.height = canvas.height
      copy.getContext('2d')?.drawImage(canvas, 0, 0)
      const ratio = Math.max(window.devicePixelRatio ?? 1, 1)
      canvas.width = width * ratio
      canvas.height = canvas.offsetHeight * ratio
      const ctx = canvas.getContext('2d')
      ctx?.scale(ratio, ratio)
      canvasRef.current?.clear()
      // redraw the old content fitted into the new size (the drawing is kept, never cleared)
      ctx?.save()
      ctx?.setTransform(1, 0, 0, 1, 0, 0)
      if (copy.width > 0 && copy.height > 0) ctx?.drawImage(copy, 0, 0, copy.width, copy.height, 0, 0, canvas.width, canvas.height)
      ctx?.restore()
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useImperativeHandle(ref, () => ({
    clear: () => {
      canvasRef.current?.clear()
      setDataUrl(null)
      onChange?.(null)
    },
    restore: (url: string) =>
      new Promise<void>((resolve) => {
        const canvas = canvasRef.current?.getCanvas()
        const image = new Image()
        image.onload = () => {
          const ctx = canvas?.getContext('2d')
          if (canvas && ctx && canvas.width > 0 && canvas.height > 0) {
            canvasRef.current?.clear()
            ctx.save()
            ctx.setTransform(1, 0, 0, 1, 0, 0)
            const margin = Math.round(Math.min(canvas.width, canvas.height) * 0.08)
            const scale = Math.min((canvas.width - margin * 2) / image.width, (canvas.height - margin * 2) / image.height, 1)
            const w = image.width * scale
            const h = image.height * scale
            ctx.drawImage(image, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h)
            ctx.restore()
          }
          setDataUrl(url)
          resolve()
        }
        image.onerror = () => resolve()
        image.src = url
      }),
    getPngDataUrl: () => {
      if (dataUrlRef.current) return dataUrlRef.current
      if (!canvasRef.current || canvasRef.current.isEmpty()) return null // nothing drawn: skip the expensive trim
      const nextUrl = getTrimmedDataUrl()
      return nextUrl && nextUrl.length > 200 ? nextUrl : null
    },
    isEmpty: () => {
      if (dataUrlRef.current) return false
      return canvasRef.current ? canvasRef.current.isEmpty() : true
    },
  }))

  const handleEnd = () => {
    if (disabled || !canvasRef.current) return
    const nextUrl = getTrimmedDataUrl()
    if (nextUrl && nextUrl.length > 200) {
      setDataUrl(nextUrl)
      onChange?.(nextUrl)
    }
  }

  return (
    <div className="space-y-2">
      {label ? <div className="text-sm font-medium text-zinc-700">{label}</div> : null}
      <div className={`theme-light rounded-lg border border-dashed border-zinc-300 bg-white ${disabled ? 'opacity-60' : ''}`}>
        <SignatureCanvas
          ref={canvasRef}
          penColor="#111827"
          canvasProps={{
            className: 'h-32 w-full rounded-lg',
          }}
          backgroundColor="white"
          clearOnResize={false}
          throttle={8}
          minWidth={1.2}
          maxWidth={2.4}
          velocityFilterWeight={0.9}
          onBegin={() => {
            if (disabled) {
              canvasRef.current?.clear()
              setDataUrl(null)
            }
          }}
          onEnd={handleEnd}
        />
      </div>
      <button
        type="button"
        onClick={() => {
          canvasRef.current?.clear()
          setDataUrl(null)
          onChange?.(null)
        }}
        disabled={disabled}
        className="text-xs font-semibold text-zinc-500 hover:text-zinc-700 disabled:opacity-60"
      >
        {clearLabel ?? t('common:actions.clear')}
      </button>
    </div>
  )
 }
)

 SignaturePad.displayName = 'SignaturePad'

 export type { SignaturePadHandle }
 export default SignaturePad
