import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'

/** Short explanation that Liftelo is in beta (all plans unlocked, billing only after 30+ days notice) + link to the price list. */
export default function BetaInfoDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation('common')
  const navigate = useNavigate()
  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent className="max-w-md p-6" data-testid="beta-info-dialog">
        <DialogTitle className="text-lg font-semibold text-zinc-900">{t('beta.title')}</DialogTitle>
        <DialogDescription className="mt-2 text-sm text-zinc-600">{t('beta.text')}</DialogDescription>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => {
              onClose()
              navigate('/dashboard/settings#billing')
            }}
          >
            {t('beta.pricingLink')}
          </Button>
          <Button onClick={onClose}>{t('actions.ok')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
