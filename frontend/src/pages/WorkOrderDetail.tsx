import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Calendar, ClipboardList, Download, ImagePlus } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'

import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import {
  apiFetch,
  closeWorkOrder,
  toggleWorkOrderItem,
  updateWorkOrderWorkLines,
  updateWorkOrderStatus,
  uploadWorkOrderAttachment,
} from '../services/api'
import { pdfUrl } from '../lib/pdf'
import type { WorkOrderDetail } from '../types/work-order-detail'
import useWorkOrder from '../hooks/queries/useWorkOrder'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import useAuthStore from '../store/authStore'
import WorkOrderEditModal from '../components/work-orders/WorkOrderEditModal'
import { useTranslation } from 'react-i18next'
import { statusLabel } from '../lib/statusLabels'
import WorkLinesDialog from '../components/work-lines/WorkLinesDialog'
import WorkLinesTable from '../components/work-lines/WorkLinesTable'
import { useFindingsRole } from '../lib/findings'
import { draftsFromWorkLines, isWorkOrderTableLocked, toWorkLinePayload, type WorkLineDraft } from '../lib/workLines'
import { setCtx, unitOptionLabel } from '../lib/units'

function StatusBadge({ status }: { status: WorkOrderDetail['status'] | string }) {
  const { t, i18n } = useTranslation()
  const map: Record<string, string> = {
    open: 'bg-blue-100 text-blue-700',
    in_progress: 'bg-yellow-100 text-yellow-700',
    completed: 'bg-green-100 text-green-700',
    cancelled: 'bg-red-100 text-red-700',
  }

  return (
    <span className={`px-3 py-1 rounded-full text-xs font-semibold ${map[status] ?? 'bg-zinc-100 text-zinc-600'}`}>
      {statusLabel(t, String(status)).replace('_', ' ').toLocaleUpperCase(i18n.language)}
    </span>
  )
}

function WorkOrderDetailPage() {
  const { t } = useTranslation()

  const { id } = useParams()
  const queryClient = useQueryClient()
  const isAdmin = useAuthStore((state) => state.isAdmin())
  const currentUserId = useAuthStore((state) => state.user?.id)
  const [editOpen, setEditOpen] = useState(false)
  const [linesOpen, setLinesOpen] = useState(false)
  const role = useFindingsRole()
  const activityLabels: Record<string, string> = {
    status_changed: t('workOrders:workOrderDetail.statusChanged'),
    item_toggled: t('workOrders:workOrderDetail.itemChecked'),
    edited: t('workOrders:workOrderDetail.workOrderEdited'),
    attachment_added: t('workOrders:workOrderDetail.attachmentAdded'),
  }
  const {
    data: workOrder,
    isLoading: loading,
    error,
  } = useWorkOrder(id)

  const formatDate = (dateString?: string | null) => {
    if (!dateString) return '-'
    const d = new Date(dateString)
    const day = String(d.getDate()).padStart(2, '0')
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const year = d.getFullYear()
    return `${day}.${month}.${year}`
  }

  const formatDateTime = (dateString?: string | null) => {
    if (!dateString) return '-'
    const d = new Date(dateString)
    const day = String(d.getDate()).padStart(2, '0')
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const year = d.getFullYear()
    const hours = String(d.getHours()).padStart(2, '0')
    const minutes = String(d.getMinutes()).padStart(2, '0')
    return `${day}.${month}.${year} ${hours}:${minutes}`
  }

  const closeMutation = useMutation({
    mutationFn: async (workOrderId: number) => closeWorkOrder(workOrderId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workOrders'] })
      if (id) {
        queryClient.invalidateQueries({ queryKey: ['workOrder', id] })
      }
    },
  })

  const statusMutation = useMutation({
    mutationFn: async ({ workOrderId, status }: { workOrderId: number; status: string }) =>
      updateWorkOrderStatus(workOrderId, status),
    onSuccess: () => {
      if (id) {
        queryClient.invalidateQueries({ queryKey: ['workOrder', id] })
      }
      queryClient.invalidateQueries({ queryKey: ['workOrders'] })
    },
  })

  const uploadAttachmentMutation = useMutation({
    mutationFn: async ({ workOrderId, file }: { workOrderId: number; file: File }) =>
      uploadWorkOrderAttachment(workOrderId, file),
    onSuccess: () => {
      if (id) {
        queryClient.invalidateQueries({ queryKey: ['workOrder', id] })
      }
    },
  })

  // work / material table: admin, or a technician assigned to this order, while the order is open
  const workLinesMutation = useMutation({
    mutationFn: ({ workOrderId, rows }: { workOrderId: number; rows: WorkLineDraft[] }) =>
      updateWorkOrderWorkLines(workOrderId, toWorkLinePayload(rows)),
    onSuccess: () => {
      if (id) {
        queryClient.invalidateQueries({ queryKey: ['workOrder', id] })
      }
      toast.success(t('workLines:dialog.saved'))
    },
    onError: (error) => {
      toast.error(error instanceof Error && error.message ? error.message : t('workLines:dialog.saveFailed'))
    },
  })

  const toggleItemMutation = useMutation({
    mutationFn: async (itemId: number) => toggleWorkOrderItem(itemId),
    onSuccess: () => {
      if (id) {
        queryClient.invalidateQueries({ queryKey: ['workOrder', id] })
      }
    },
  })

  const {
    data: activities,
    isLoading: activityLoading,
  } = useQuery({
    queryKey: ['workOrderActivity', id],
    queryFn: () => apiFetch<Array<{
      id: number
      action: string
      created_at: string
      user?: { name?: string | null; full_name?: string | null; username?: string | null }
      user_name?: string | null
    }>>(`/api/work-orders/${id}/activity`),
    enabled: Boolean(id),
  })

  const assignedUsers = useMemo(() => workOrder?.assigned_users ?? [], [workOrder])
  const elevators = useMemo(() => workOrder?.elevators ?? [], [workOrder])
  const items = useMemo(() => workOrder?.items ?? [], [workOrder])
  const canToggleItems = useMemo(() => {
    if (!workOrder) return false
    if (isAdmin) return true
    return assignedUsers.some((user) => user.id === currentUserId)
  }, [assignedUsers, currentUserId, isAdmin, workOrder])
  const workLines = useMemo(() => workOrder?.work_lines ?? [], [workOrder])
  const tableLocked = isWorkOrderTableLocked(workOrder?.status)
  const canEditWorkLines = useMemo(() => {
    if (!workOrder || tableLocked || role === 'viewer') return false
    if (isAdmin) return true
    return assignedUsers.some((user) => user.id === currentUserId)
  }, [assignedUsers, currentUserId, isAdmin, role, tableLocked, workOrder])
  const totalItems = items.length
  const completedItems = useMemo(
    () => items.filter((item) => item.is_completed).length,
    [items]
  )
  const progressPercent = totalItems === 0 ? 0 : Math.round((completedItems / totalItems) * 100)

  const isOverdue = useMemo(() => {
    if (!workOrder?.due_date || workOrder.status !== 'open') {
      return false
    }
    return new Date(workOrder.due_date).getTime() < new Date().getTime()
  }, [workOrder])

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="h-6 w-64 animate-pulse rounded-md bg-zinc-200/70" />
        <div className="grid gap-6 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, index) => (
            <Card key={`workorder-detail-skeleton-${index}`} className="p-6 shadow-sm">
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
        <h2 className="mt-4 text-lg font-semibold text-zinc-900">{t('common:states.error')}</h2>
        <p className="mt-2 text-sm text-zinc-500">
          {error instanceof Error ? error.message : t('workOrders:workOrderDetail.weCanTLoadWork')}
        </p>
      </Card>
    )
  }

  if (!workOrder) {
    return <div className="p-6 text-sm text-zinc-500">{t('common:states.loading')}</div>
  }

  const handleClose = async () => {
    if (!workOrder || closeMutation.isPending) return

    const previous = workOrder
    queryClient.setQueryData<WorkOrderDetail | undefined>(['workOrder', id], {
      ...workOrder,
      status: 'completed',
    })

    try {
      await closeMutation.mutateAsync(workOrder.id)
    } catch (err) {
      queryClient.setQueryData(['workOrder', id], previous)
      console.error('Failed to close work order', err)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold text-zinc-900">{workOrder.location_name}</h1>
            {isAdmin ? (
              <Button size="sm" variant="outline" onClick={() => setEditOpen(true)}>
                {t('workOrders:workOrderDetail.editWorkOrder')}
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-sm text-zinc-500">
            <div className="flex items-center gap-2">
              <StatusBadge status={workOrder.status} />
              {isAdmin ? (
                <select
                  value={workOrder.status}
                  onChange={async (event) => {
                    const nextStatus = event.target.value
                    if (!workOrder) return
                    try {
                      await statusMutation.mutateAsync({ workOrderId: workOrder.id, status: nextStatus })
                    } catch (err) {
                      console.error(err)
                    }
                  }}
                  className="h-8 rounded-full border border-zinc-200 bg-white px-3 text-xs font-semibold text-zinc-700 shadow-sm"
                >
                  <option value="open">{t('common:status.open')}</option>
                  <option value="in_progress">{t('common:status.in_progress')}</option>
                  <option value="completed">{t('common:status.completed')}</option>
                  <option value="cancelled">{t('common:status.cancelled')}</option>
                </select>
              ) : null}
            </div>
            <div className="flex items-center gap-1">
              <Calendar className="h-4 w-4 text-zinc-400" />
              <span>{t('workOrders:workOrderDetail.issued')} {formatDate(workOrder.issued_date)}</span>
            </div>
            <div className="flex items-center gap-1">
              <Calendar className="h-4 w-4 text-zinc-400" />
              <span>{t('workOrders:workOrderDetail.due')} {formatDate(workOrder.due_date)}</span>
            </div>
            {isOverdue ? (
              <Badge className="bg-rose-100 text-rose-700">{t('common:status.overdue')}</Badge>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-3">
          {workOrder.status === 'open' ? (
            <Button
              size="sm"
              className="transition-colors duration-300"
              disabled={closeMutation.isPending}
              onClick={handleClose}
            >
              {closeMutation.isPending ? t('workOrders:workOrderDetail.closing') : t('workOrders:workOrderDetail.closeWorkOrder')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              window.open(
                pdfUrl(`/api/work-orders/${workOrder.id}/pdf`),
                '_blank',
                'noopener,noreferrer'
              )
            }
          >
            <Download className="h-4 w-4" />
            {t('common:actions.downloadPdf')}
          </Button>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-zinc-900">{t('common:labels.assignedUsers')}</h2>
          <div className="mt-4 flex flex-wrap gap-2">
            {assignedUsers.length === 0 ? (
              <span className="text-sm text-zinc-500">-</span>
            ) : (
              assignedUsers.map((user) => (
                <Badge key={user.id} variant="secondary">
                  {user.name ?? user.full_name}
                </Badge>
              ))
            )}
          </div>
        </Card>
        <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-zinc-900">{t('common:labels.elevators', { context: setCtx(elevators) })}</h2>
          <div className="mt-4 space-y-2 text-sm text-zinc-500">
            {elevators.length === 0 ? (
              <span>-</span>
            ) : (
              elevators.map((elevator) => (
                <div key={elevator.id}>{unitOptionLabel(t, { label: elevator.name ?? elevator.label, unit_type: elevator.unit_type })}</div>
              ))
            )}
          </div>
        </Card>
        <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm lg:col-span-2">
          <h2 className="text-sm font-semibold text-zinc-900">{t('common:labels.generalComment')}</h2>
          <div className="mt-4 rounded-2xl border border-zinc-200 bg-zinc-50 p-6 text-base leading-relaxed whitespace-pre-wrap">
            {workOrder.general_comment || '-'}
          </div>
        </Card>
        {workOrder.findings && workOrder.findings.length > 0 ? (
          <Card data-testid="work-order-findings" className="rounded-xl border border-zinc-200 p-6 shadow-sm lg:col-span-3">
            <h2 className="text-sm font-semibold text-zinc-900">{t('workOrders:workOrderDetail.linkedFaults')}</h2>
            <div className="mt-3 flex flex-wrap gap-2">
              {workOrder.findings.map((finding) => (
                <Link
                  key={finding.id}
                  to={`/dashboard/findings?id=${finding.id}`}
                  className="rounded-full border border-zinc-200 px-3 py-1 text-sm font-medium text-zinc-800 underline-offset-2 hover:underline"
                >
                  {t('workOrders:workOrderDetail.linkedFault', { id: finding.id, elevator: finding.elevator_label })}
                </Link>
              ))}
            </div>
          </Card>
        ) : null}
      </div>

      <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
        <h2 className="text-sm font-semibold text-zinc-900">{t('workOrders:workOrderDetail.workOrderItems')}</h2>
        <div className="mt-4 divide-y divide-zinc-100">
          {items.length === 0 ? (
            <div className="py-3 text-sm text-zinc-500">{t('workOrders:workOrderDetail.noItemsWorkOrder')}</div>
          ) : (
            items.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={async () => {
                  if (!canToggleItems || toggleItemMutation.isPending) return
                  try {
                    await toggleItemMutation.mutateAsync(item.id)
                  } catch (err) {
                    console.error(err)
                  }
                }}
                className={`flex w-full items-start gap-3 py-3 text-left text-sm transition ${
                  canToggleItems ? 'hover:bg-zinc-50' : 'cursor-not-allowed opacity-60'
                }`}
              >
                <input
                  type="checkbox"
                  checked={!!item.is_completed}
                  readOnly
                  className="mt-1 h-4 w-4 rounded border-zinc-300"
                />
                <div className={item.is_completed ? 'text-zinc-400 line-through' : 'text-zinc-900'}>
                  {item.text ?? item.description}
                </div>
              </button>
            ))
          )}
        </div>
        <div className="mt-6">
          <div className="mb-2 flex justify-between text-sm text-zinc-500">
            <span>{t('common:labels.progress')}</span>
            <span>{progressPercent}%</span>
          </div>
          <div className="h-3 w-full overflow-hidden rounded-full bg-zinc-200">
            <div
              className="h-full bg-gradient-to-r from-blue-500 to-green-500 transition-all duration-500"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>

        <div className="mt-8">
          <h3 className="text-sm font-semibold text-zinc-900">{t('common:labels.activity')}</h3>
          <div className="mt-4 space-y-4">
            {activityLoading ? (
              <div className="text-sm text-zinc-500">{t('common:states.loadingActivity')}</div>
            ) : activities && activities.length > 0 ? (
              activities.map((activity, index) => {
                const isLast = index === activities.length - 1
                const userName =
                  activity.user?.name ||
                  activity.user?.full_name ||
                  activity.user?.username ||
                  activity.user_name ||
                  '-'
                return (
                  <div key={activity.id} className="relative pl-6">
                    <span className="absolute left-0 top-1.5 h-2 w-2 rounded-full bg-zinc-300" />
                    {!isLast ? (
                      <span className="absolute left-[3px] top-4 h-full w-px bg-zinc-200" />
                    ) : null}
                    <div className="text-sm text-zinc-700">{userName}</div>
                    <div className="text-xs text-zinc-500">
                      {activityLabels[activity.action] ?? activity.action} · {formatDateTime(activity.created_at)}
                    </div>
                  </div>
                )
              })
            ) : (
              <div className="text-sm text-zinc-500">{t('common:empty.noActivity')}</div>
            )}
          </div>
        </div>
      </Card>

      <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm" data-testid="work-order-work-lines">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-zinc-900">{t('workLines:view.title')}</h2>
          {canEditWorkLines ? (
            <Button size="sm" variant="outline" onClick={() => setLinesOpen(true)} data-testid="work-order-lines-edit">
              {t('workLines:workOrder.edit')}
            </Button>
          ) : null}
        </div>
        <div className="mt-4">
          <WorkLinesTable lines={workLines} />
          {tableLocked ? <p className="mt-3 text-xs text-zinc-500">{t('workLines:workOrder.readOnlyClosed')}</p> : null}
        </div>
      </Card>
      {canEditWorkLines ? (
        <WorkLinesDialog
          open={linesOpen}
          onOpenChange={setLinesOpen}
          value={draftsFromWorkLines(workLines)}
          applyLabel="save"
          busy={workLinesMutation.isPending}
          idPrefix="wo-detail-wl"
          onApply={(rows) => workLinesMutation.mutateAsync({ workOrderId: workOrder.id, rows }).then(() => undefined)}
        />
      ) : null}

      <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900">{t('workOrders:workOrderDetail.attachments')}</h2>
            <p className="text-xs text-zinc-500">{t('workOrders:workOrderDetail.filesAttachedWorkOrder')}</p>
          </div>
          {isAdmin ? (
            <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-semibold text-blue-600">
              <ImagePlus className="h-4 w-4" />
              {t('common:actions.upload')}
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={async (event) => {
                  const file = event.target.files?.[0]
                  if (!file || !workOrder) return
                  try {
                    await uploadAttachmentMutation.mutateAsync({ workOrderId: workOrder.id, file })
                  } catch (err) {
                    console.error(err)
                  } finally {
                    event.currentTarget.value = ''
                  }
                }}
              />
            </label>
          ) : null}
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(workOrder.attachments ?? []).length === 0 ? (
            <div className="col-span-full text-sm text-zinc-500">{t('workOrders:workOrderDetail.noAttachments')}</div>
          ) : (
            workOrder.attachments?.map((attachment) => (
              <button
                key={attachment.id}
                type="button"
                onClick={() => window.open(attachment.url, '_blank', 'noopener,noreferrer')}
                className="h-[100px] w-[100px] overflow-hidden rounded-xl border border-zinc-200 bg-zinc-50"
              >
                <img src={attachment.url} alt={t('workOrders:workOrderDetail.attachment')} className="h-full w-full object-cover" />
              </button>
            ))
          )}
        </div>
      </Card>

      {isAdmin ? (
        <WorkOrderEditModal open={editOpen} onOpenChange={setEditOpen} workOrder={workOrder} />
      ) : null}
    </div>
  )
}

export default WorkOrderDetailPage
