import { ChevronRight, FileClock } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Badge } from '../ui/badge'
import { Card } from '../ui/card'
import { useDrafts } from '../../hooks/useDraftCount'
import { DRAFTS_PATH, draftPath } from '../../lib/drafts/draftPaths'

const MAX_ROWS = 3

/** Home shortcut: unfinished RMS / intervention drafts of this device (hidden when there are none). */
function DraftsCard() {
  const { t } = useTranslation('drafts')
  const { items, count } = useDrafts()
  if (count === 0) return null
  const rowClass = 'flex min-h-11 items-center gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-sm hover:bg-zinc-50'
  return (
    <Card data-testid="home-drafts-card" className="space-y-3 rounded-2xl border border-zinc-300 p-4 shadow-sm sm:p-6">
      <div className="flex items-center gap-2">
        <FileClock className="h-5 w-5 text-zinc-700" aria-hidden="true" />
        <h2 className="text-base font-semibold text-zinc-900">{t('home.title')}</h2>
        <Badge variant="secondary">{count}</Badge>
      </div>
      <div className="space-y-2">
        {items.slice(0, MAX_ROWS).map((draft) => (
          <Link key={draft.key} to={draftPath(draft.kind, draft.id)} className={rowClass} data-testid="home-draft-row">
            <Badge variant="secondary">{t(`kind.${draft.kind}`)}</Badge>
            <span className="min-w-0 flex-1 truncate font-medium text-zinc-900">{draft.title || t('card.noLocation')}</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-zinc-400" />
          </Link>
        ))}
      </div>
      <Link to={DRAFTS_PATH} className="inline-flex min-h-9 items-center text-xs font-medium text-zinc-500 underline-offset-2 hover:underline" data-testid="home-drafts-link">
        {t('home.open')}
      </Link>
    </Card>
  )
}

export default DraftsCard
