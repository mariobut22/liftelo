import { Calendar, ClipboardList, Download, MapPin } from 'lucide-react'
import { useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import useRmsVisit from '../hooks/queries/useRmsVisit'
import useLocationElevators from '../hooks/queries/useLocationElevators'
import { setCtx } from '../lib/units'
import { UnitTypeBadge } from '../components/units/UnitTypeBadge'
import { API_BASE_URL } from '../services/api'
import { getLocale } from '../i18n'
import { pdfUrl } from '../lib/pdf'
import { rmsStatusLabel } from '../lib/rmsStatus'
import ReportSignaturePanel from '../components/signature/ReportSignaturePanel'

const formatDate = (value?: string | null) =>
  value ? new Date(value).toLocaleDateString(getLocale()) : '—'

function RmsDetailPage() {
  const { t } = useTranslation('rms')
  const { t: tSig } = useTranslation('signature')
  const { id } = useParams()
  const { data, isLoading: loading, error } = useRmsVisit(id)
  const { data: units } = useLocationElevators(data?.location_id) // unit types of the location (escalator wording)
  const unitByLabel = (label: string) => units?.find((unit) => unit.label === label)

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="h-6 w-64 animate-pulse rounded-md bg-zinc-200/70" />
        <div className="grid gap-6 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, index) => (
            <Card key={`rms-detail-skeleton-${index}`} className="p-6 shadow-sm">
              <div className="h-4 w-32 animate-pulse rounded-md bg-zinc-200/70" />
              <div className="mt-4 h-4 w-40 animate-pulse rounded-md bg-zinc-200/70" />
            </Card>
          ))}
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <Card className="mx-auto w-full max-w-lg rounded-xl border border-zinc-200 p-6 text-center shadow-sm">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-zinc-100 text-zinc-500">
          <ClipboardList className="h-5 w-5" />
        </div>
        <h2 className="mt-4 text-lg font-semibold text-zinc-900">{t('detail.error.title')}</h2>
        <p className="mt-2 text-sm text-zinc-500">
          {error instanceof Error ? error.message : t('detail.error.loadFailed')}
        </p>
      </Card>
    )
  }

  if (!data) {
    return <div className="p-6 text-sm text-zinc-500">{t('detail.empty.noData')}</div>
  }

  const rmsPdfUrl = pdfUrl(`/api/rms/${data.id}/pdf`)

  return (
    <div className="space-y-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-2">
            <h1 className="text-2xl font-semibold text-zinc-900">{t('detail.title')}</h1>
            <div className="flex flex-wrap items-center gap-3 text-sm text-zinc-500">
            <div className="flex items-center gap-1">
              <MapPin className="h-4 w-4 text-zinc-400" />
              <span>{t('detail.locationId')} {data.location_id}</span>
            </div>
            <div className="flex items-center gap-1">
              <Calendar className="h-4 w-4 text-zinc-400" />
              <span>{t('detail.visit')} {formatDate(data.visit_date)}</span>
            </div>
            <div className="flex items-center gap-1">
              <Calendar className="h-4 w-4 text-zinc-400" />
              <span>{t('detail.created')} {formatDate(data.created_at)}</span>
            </div>
            {data.rms_month ? (
              <Badge variant="secondary">
                {t('detail.rmsMonth')} {data.rms_month}
              </Badge>
            ) : null}
            {data.signature_status === 'signed' ? (
              <Badge className="bg-emerald-100 text-emerald-700">{t('detail.signed')}</Badge>
            ) : null}
          </div>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => window.open(rmsPdfUrl, '_blank', 'noopener,noreferrer')}
        >
          <Download className="h-4 w-4" />
          {t('detail.downloadPdf')}
        </Button>
      </div>

      <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
        <h2 className="mb-4 text-sm font-semibold text-zinc-900">{tSig('panel.title')}</h2>
        <ReportSignaturePanel type="rms" id={data.id} />
      </Card>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm lg:col-span-2">
          <h2 className="text-sm font-semibold text-zinc-900">{t('detail.items.title', { context: setCtx(units) })}</h2>
          <div className="mt-4 divide-y divide-zinc-100">
            {data.items?.length ? (
              data.items.map((item) => (
                <div key={item.id} className="flex flex-col gap-1 py-3 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="flex flex-wrap items-center gap-2 font-medium text-zinc-900">
                      {item.elevator_label}
                      <UnitTypeBadge unit={unitByLabel(item.elevator_label)} />
                    </span>
                    <Badge variant="secondary">{rmsStatusLabel(t, item.status, unitByLabel(item.elevator_label))}</Badge>
                  </div>
                  {item.comment ? <p className="text-zinc-500">{item.comment}</p> : null}
                </div>
              ))
            ) : (
              <div className="py-3 text-sm text-zinc-500">{t('detail.items.empty')}</div>
            )}
          </div>
        </Card>
        <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-zinc-900">{t('detail.notes.title')}</h2>
          <p className="mt-4 text-sm text-zinc-500">{data.notes_general || t('detail.notes.emptyValue')}</p>
        </Card>
        <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-zinc-900">{t('detail.signatures.title')}</h2>
          <div className="mt-4 space-y-4 text-sm text-zinc-600">
            <div>
              <div className="text-xs font-semibold text-zinc-500">{t('detail.signatures.technician')}</div>
              {data.technician_signature_path ? (
                <img
                  src={`${API_BASE_URL}${data.technician_signature_path}`}
                  alt={t('detail.signatures.technician')}
                  className="mt-2 h-20 w-auto rounded border border-zinc-200 bg-white"
                />
              ) : (
                <div className="mt-2 text-zinc-400">{t('detail.notes.emptyValue')}</div>
              )}
            </div>
            <div>
              <div className="text-xs font-semibold text-zinc-500">{t('detail.signatures.client')}</div>
              {data.client_signature_path ? (
                <img
                  src={`${API_BASE_URL}${data.client_signature_path}`}
                  alt={t('detail.signatures.client')}
                  className="mt-2 h-20 w-auto rounded border border-zinc-200 bg-white"
                />
              ) : (
                <div className="mt-2 text-zinc-400">{t('detail.notes.emptyValue')}</div>
              )}
            </div>
            <div className="text-xs text-zinc-500">{t('detail.signatures.date')} {formatDate(data.signed_at)}</div>
          </div>
        </Card>
      </div>
    </div>
  )
}

export default RmsDetailPage
