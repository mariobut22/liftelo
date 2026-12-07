import { useEffect, useState } from 'react'
import { ClipboardList, FileClock, Trash2, Wrench } from 'lucide-react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { useDrafts } from '../hooks/useDraftCount'
import { getLocale } from '../i18n'
import { currentOwner } from '../lib/offline/enqueue'
import type { DraftRecord } from '../lib/drafts/draftCore'
import { draftPath } from '../lib/drafts/draftPaths'
import { draftStorage } from '../lib/drafts/draftStorage'
import { formatAgeAgo } from '../lib/relativeTime'

/** "Drafts": every unfinished RMS / intervention kept on this device for the signed-in account. Tap = continue where you stopped. */
function Drafts() {
  const { t } = useTranslation('drafts')
  const { items, loaded, reload } = useDrafts()
  const [deleting, setDeleting] = useState<DraftRecord | null>(null)
  const available = draftStorage.available()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000)
    return () => window.clearInterval(timer)
  }, [])

  // opening the list also runs the 60-day cleanup
  useEffect(() => {
    if (!available) return
    draftStorage
      .purgeExpired()
      .then(() => reload())
      .catch((error) => console.error('[draft] cleanup failed', error))
  }, [available, reload])

  const confirmDelete = async () => {
    const target = deleting
    const owner = currentOwner()
    setDeleting(null)
    if (!target || !owner) return
    try {
      await draftStorage.remove(owner, target.kind, target.id)
      toast.success(t('toast.deleted'))
    } catch (error) {
      console.error('[draft] could not delete', error)
    }
    await reload()
  }

  const ago = (updatedAt: number) => {
    const text = formatAgeAgo((now - updatedAt) / 1000)
    return text ?? t('card.justNow')
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4" data-testid="drafts-page">
      <div>
        <h1 className="text-xl font-semibold text-zinc-900">{t('title')}</h1>
        <p className="text-sm text-zinc-500">{t('description')}</p>
      </div>

      {!available ? (
        <Card className="p-6 text-center" data-testid="drafts-unavailable">
          <p className="font-medium text-zinc-900">{t('unavailable.title')}</p>
          <p className="mt-1 text-sm text-zinc-500">{t('unavailable.description')}</p>
        </Card>
      ) : loaded && items.length === 0 ? (
        <Card className="flex flex-col items-center gap-2 p-8 text-center" data-testid="drafts-empty">
          <FileClock className="h-8 w-8 text-zinc-400" aria-hidden="true" />
          <p className="font-medium text-zinc-900">{t('empty.title')}</p>
          <p className="text-sm text-zinc-500">{t('empty.description')}</p>
        </Card>
      ) : (
        <ul className="space-y-3" data-testid="drafts-list">
          {items.map((draft) => {
            const Icon = draft.kind === 'rms' ? ClipboardList : Wrench
            return (
              <li key={draft.key} data-testid="draft-card" data-kind={draft.kind} data-draft-id={draft.id}>
                <Card className="flex items-stretch gap-2 p-3 sm:p-4">
                  <Link to={draftPath(draft.kind, draft.id)} className="flex min-w-0 flex-1 items-start gap-3 rounded-lg" data-testid="draft-open" aria-label={t('card.open')}>
                    <Icon className="mt-1 h-5 w-5 shrink-0 text-zinc-500" aria-hidden="true" />
                    <span className="min-w-0 flex-1 space-y-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <Badge variant="secondary">{t(`kind.${draft.kind}`)}</Badge>
                        <span className="truncate font-medium text-zinc-900" data-testid="draft-title">
                          {draft.title || t('card.noLocation')}
                        </span>
                      </span>
                      <span className="block text-xs text-zinc-500">
                        {draft.date ? `${t('card.date', { date: new Date(draft.date).toLocaleDateString(getLocale()) })} · ` : ''}
                        <span data-testid="draft-edited">{t('card.lastEdited', { ago: ago(draft.updatedAt) })}</span>
                      </span>
                      <span className="block text-xs text-zinc-500">
                        {draft.progress ? t('card.progress', { done: draft.progress.done, total: draft.progress.total }) : ''}
                        {draft.photos.length > 0 ? `${draft.progress ? ' · ' : ''}${t('card.photos', { count: draft.photos.length })}` : ''}
                      </span>
                    </span>
                  </Link>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-11 w-11 shrink-0 self-center p-0 text-zinc-500"
                    onClick={() => setDeleting(draft)}
                    aria-label={t('card.delete')}
                    data-testid="draft-delete"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </Card>
              </li>
            )
          })}
        </ul>
      )}

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="max-w-md">
          <DialogTitle>{t('delete.title')}</DialogTitle>
          <DialogDescription>{t('delete.description')}</DialogDescription>
          <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" className="h-11" onClick={() => setDeleting(null)}>
              {t('delete.cancel')}
            </Button>
            <Button type="button" variant="destructive" className="h-11" onClick={() => void confirmDelete()} data-testid="draft-delete-confirm">
              {t('delete.confirm')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default Drafts
