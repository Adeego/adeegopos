'use client'

import Link from 'next/link'
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Calculator, CheckCircle2, Lock, PlayCircle, RefreshCw, Settings } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/use-toast'
import useStaffStore from '@/stores/staffStore'
import useWsinfoStore from '@/stores/wsinfo'
import { can } from '@/lib/rbac'

const money = (value) => `KES ${Number(value || 0).toFixed(2)}`
const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0
const actorId = (actor) => actor?._id || actor?.id || null
const REGISTER_LOAD_TIMEOUT_MS = 30000

const withTimeout = (promise, milliseconds) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error('Register loading timed out. Check database sync and try again.')), milliseconds)),
])

const statusLabel = (status) => status === 'balanced' ? 'Balanced' : status === 'within_tolerance' ? 'Within tolerance' : 'Approval required'

export function ClosingResult({ result, tolerance }) {
  if (!result) return null
  const rows = [['Cash', 'cash'], ['M-Pesa', 'mpesa'], ['Total', 'total']]
  const status = result.varianceStatus
  return <Card className={status === 'approval_required' ? 'border-red-200' : status === 'within_tolerance' ? 'border-amber-200' : 'border-emerald-200'}>
    <CardHeader><div className="flex items-center justify-between gap-3"><CardTitle className="text-base">Balance result</CardTitle><Badge variant={status === 'approval_required' ? 'destructive' : 'secondary'}>{statusLabel(status)}</Badge></div></CardHeader>
    <CardContent className="space-y-3">
      <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left"><th className="py-2">Method</th><th className="py-2 text-right">Physical</th><th className="py-2 text-right">Reserve</th><th className="py-2 text-right">Recorded</th><th className="py-2 text-right">Expected</th><th className="py-2 text-right">Variance</th></tr></thead><tbody>{rows.map(([label, key]) => <tr key={key} className="border-b last:border-0"><td className="py-2 font-medium">{label}</td><td className="py-2 text-right">{money(result.declaredBalances?.[key])}</td><td className="py-2 text-right">{money(result.reserveBalances?.[key])}</td><td className="py-2 text-right">{money(result.countedBalances?.[key])}</td><td className="py-2 text-right">{money(result.expectedBalances?.[key])}</td><td className={`py-2 text-right font-semibold ${Number(result.variances?.[key]) < 0 ? 'text-red-600' : Number(result.variances?.[key]) > 0 ? 'text-amber-600' : 'text-emerald-700'}`}>{money(result.variances?.[key])}</td></tr>)}</tbody></table></div>
      <p className="text-xs text-muted-foreground">Combined shortage tolerance applied: {money(result.combinedShortageToleranceApplied ?? result.combinedShortageTolerance ?? tolerance)}</p>
    </CardContent>
  </Card>
}

export default function RegisterBalancing({ defaultOpen = false, onShiftChange }) {
  const { toast } = useToast()
  const staff = useStaffStore((state) => state.staff)
  const storeNo = useWsinfoStore((state) => state.wsinfo?.storeNo || '')
  const [open, setOpen] = useState(defaultOpen)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [session, setSession] = useState(null)
  const [pendingSession, setPendingSession] = useState(null)
  const [centralControl, setCentralControl] = useState(null)
  const [previous, setPrevious] = useState(null)
  const [defaults, setDefaults] = useState({ cash: 0, mpesa: 0 })
  const [setupError, setSetupError] = useState('')
  const [cash, setCash] = useState('0')
  const [mpesa, setMpesa] = useState('0')
  const [cashReserve, setCashReserve] = useState('0')
  const [mpesaReserve, setMpesaReserve] = useState('0')
  const [preview, setPreview] = useState(null)
  const [closingResult, setClosingResult] = useState(null)
  const [canConfigureRegister, setCanConfigureRegister] = useState(false)
  const [tolerance, setTolerance] = useState('100')
  const [notes, setNotes] = useState('')
  const [reasons, setReasons] = useState({})
  const [takeoverReason, setTakeoverReason] = useState('')

  const load = useCallback(async () => {
    if (!storeNo) return
    setLoading(true)
    try {
      const result = await withTimeout(
        window.electronAPI.realmOperation('getRegisterSession', storeNo),
        REGISTER_LOAD_TIMEOUT_MS
      )
      if (!result.success) throw new Error(result.error)
      setSession(result.activeSession || null)
      setPendingSession(result.pendingSession || null)
      setReasons(Object.fromEntries((result.activeSession?.submissionHistory?.at(-1)?.unpaidDeclarations || []).map((entry) => [entry.saleId, entry.reason || ''])))
      setCentralControl(result.centralControl || null)
      setPrevious(result.previousClosedSession || null)
      setDefaults(result.openingDefaults || { cash: 0, mpesa: 0 })
      setSetupError(result.setupError || '')
      setCash(String(result.activeSession?.declaredBalances?.cash || 0))
      setMpesa(String(result.activeSession?.declaredBalances?.mpesa || 0))
      setCashReserve(String(result.activeSession?.reserveBalances?.cash ?? result.openingReserves?.cash ?? 0))
      setMpesaReserve(String(result.activeSession?.reserveBalances?.mpesa ?? result.openingReserves?.mpesa ?? 0))
      setTolerance(String(result.registerSettings?.combinedShortageTolerance ?? 100))
      setCanConfigureRegister(Boolean(result.canConfigureRegister))
      setPreview(null)
      setNotes(result.activeSession?.notes || '')
    } catch (error) {
      toast({ title: 'Register error', description: error.message, variant: 'destructive' })
    } finally {
      setLoading(false)
    }
  }, [storeNo, toast])

  useEffect(() => { if (open) load() }, [open, load])

  const isShiftCashier = actorId(session?.openedBy) === actorId(staff)
  const unpaid = preview?.unpaidDeclarations || session?.unpaidDeclarations || []
  const counted = useMemo(() => ({ cash: number(cash), mpesa: number(mpesa) }), [cash, mpesa])
  const reserves = useMemo(() => ({ cash: number(cashReserve), mpesa: number(mpesaReserve) }), [cashReserve, mpesaReserve])
  const invalidReserve = reserves.cash < 0 || reserves.mpesa < 0 || reserves.cash > counted.cash || reserves.mpesa > counted.mpesa
  const needsApproval = Boolean(preview?.approvalRequired)
  const firstShift = !previous
  const isCentralShiftCashier = actorId(centralControl?.cashier) === actorId(staff)

  const openShift = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.realmOperation('openRegisterSession', {
        storeNo,
        openingBalances: firstShift ? { cash: number(cash), mpesa: number(mpesa) } : undefined,
      })
      if (!result.success) {
        if (result.control?.status === 'open') await load()
        throw new Error(result.error)
      }
      setSession(result.activeSession)
      setCentralControl(null)
      setCash('0'); setMpesa('0')
      setCashReserve(String(result.activeSession?.reserveBalances?.cash || 0))
      setMpesaReserve(String(result.activeSession?.reserveBalances?.mpesa || 0))
      setClosingResult(null); setPreview(null)
      onShiftChange?.(result.activeSession)
      toast({ title: 'Shift opened', description: 'This register is now assigned to you.' })
    } catch (error) {
      toast({ title: 'Unable to open shift', description: error.message, variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const changeBalance = (setter) => (event) => {
    setter(event.target.value)
    setPreview(null)
  }

  const checkBalance = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.realmOperation('previewRegisterClose', {
        storeNo,
        sessionId: session._id,
        declaredBalances: counted,
        reserveBalances: reserves,
      })
      if (!result.success) throw new Error(result.error)
      setPreview(result)
    } catch (error) {
      toast({ title: 'Unable to check balance', description: error.message, variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const saveTolerance = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.realmOperation('updateRegisterSettings', {
        storeNo,
        combinedShortageTolerance: number(tolerance),
      })
      if (!result.success) throw new Error(result.error)
      setTolerance(String(result.settings.combinedShortageTolerance))
      setPreview(null)
      toast({ title: 'Register settings saved', description: `Combined shortage tolerance is now ${money(result.settings.combinedShortageTolerance)}.` })
    } catch (error) {
      toast({ title: 'Unable to save settings', description: error.message, variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const closeShift = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.realmOperation('closeRegisterSession', {
        storeNo, sessionId: session?._id || pendingSession?._id, declaredBalances: counted, reserveBalances: reserves,
        previewFingerprint: preview?.previewFingerprint, notes,
        unpaidDeclarations: unpaid.map((sale) => ({ saleId: sale.saleId, reason: reasons[sale.saleId] || '' })),
      })
      if (!result.success) {
        if (result.recheckRequired) setPreview(null)
        throw new Error(result.error)
      }
      setSession(null)
      setCentralControl(null)
      setPendingSession(result.pendingSession || null)
      setPreview(null)
      onShiftChange?.(null)
      if (result.pendingSession) {
        toast({ title: 'Shift submitted for review', description: 'A separate Manager or Owner must review it before the next shift can open.' })
        return
      }
      setPrevious(result.closedSession)
      setDefaults(result.closedSession.countedBalances)
      setClosingResult(result.closedSession)
      setCashReserve(String(result.closedSession.reserveBalances?.cash || 0))
      setMpesaReserve(String(result.closedSession.reserveBalances?.mpesa || 0))
      setReasons({})
      toast({ title: 'Shift closed', description: result.warning || 'Closing balances are locked and will open the next shift.' })
    } catch (error) {
      await load()
      toast({ title: 'Unable to complete closing', description: error.message, variant: 'destructive' })
    } finally { setBusy(false) }
  }

  const takeOver = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.realmOperation('takeOverRegisterSession', { storeNo, sessionId: session._id, reason: takeoverReason })
      if (!result.success) throw new Error(result.error)
      setSession(result.activeSession)
      setCentralControl(null)
      setTakeoverReason('')
      onShiftChange?.(result.activeSession)
      toast({ title: 'Shift taken over', description: 'The emergency takeover was recorded in the audit history.' })
    } catch (error) {
      toast({ title: 'Unable to take over shift', description: error.message, variant: 'destructive' })
    } finally { setBusy(false) }
  }

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="outline"><Calculator className="mr-2 h-4 w-4" />Register Shift</Button></DialogTrigger>
    <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto">
      <DialogHeader><DialogTitle>Register Shift</DialogTitle><DialogDescription>Cash and M-Pesa only. Every movement is assigned to one cashier and one shift.</DialogDescription></DialogHeader>
      {loading ? <p className="py-8 text-center text-sm text-muted-foreground">Loading shift…</p> : <div className="space-y-4">
        {setupError && <Card className="border-red-200 bg-red-50"><CardContent className="pt-4 text-sm text-red-700">{setupError}</CardContent></Card>}
        {canConfigureRegister && <Card><CardHeader><CardTitle className="flex items-center gap-2 text-base"><Settings className="h-4 w-4" />Register Settings</CardTitle></CardHeader><CardContent className="flex flex-wrap items-end gap-3"><div className="space-y-1"><Label>Combined shortage tolerance (KES)</Label><Input type="number" min="0" value={tolerance} onChange={(event) => setTolerance(event.target.value)} /></div><Button variant="outline" onClick={saveTolerance} disabled={busy || number(tolerance) < 0}>Save tolerance</Button></CardContent></Card>}
        {pendingSession || ['pending_approval', 'closing'].includes(centralControl?.status) ? <>
          <Card className="border-amber-200 bg-amber-50"><CardHeader><CardTitle className="text-base">{(pendingSession?.status || centralControl?.status) === 'closing' ? 'Closing needs recovery' : 'Awaiting manager review'}</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
            <p>{(pendingSession?.status || centralControl?.status) === 'closing' ? 'Retry on the device that started closing to finish posting the saved balances.' : 'The submitted balances are locked. A separate Manager or Owner must approve or return this shift.'}</p>
            <p>The next shift is blocked until this is resolved.</p>
            {centralControl?.operationLock && <p>Sync needs recovery on the device that started closing. Refresh there to retry.</p>}
            {pendingSession?.status === 'closing' && actorId(pendingSession.submittedBy) === actorId(staff) && <Button onClick={closeShift} disabled={busy}>Retry closing</Button>}
            {can(staff, 'register:review') && <Link href="/cashier/shifts?tab=review"><Button variant="outline">Open Manager Review</Button></Link>}
          </CardContent></Card>
          {pendingSession && <ClosingResult result={pendingSession} tolerance={tolerance} />}
        </> : closingResult ? <><ClosingResult result={closingResult} tolerance={tolerance} /><Button onClick={() => setClosingResult(null)}>Done</Button></> : !session && centralControl?.status === 'open' ? <Card className="border-amber-200 bg-amber-50"><CardContent className="space-y-3 pt-4 text-sm text-amber-800">
          <div><p className="text-xs">Active central shift</p><p className="font-semibold">{centralControl.cashier?.name || 'Another cashier'}</p></div>
          {isCentralShiftCashier
            ? <><p>Your shift is active centrally but has not reached this device yet.</p><Button onClick={openShift} disabled={busy}><RefreshCw className="mr-2 h-4 w-4" />{busy ? 'Recovering…' : 'Recover my shift'}</Button></>
            : <p>Wait until this cashier closes the shift.</p>}
        </CardContent></Card> : !session ? <>
          <Card><CardHeader><CardTitle className="text-base">Open next shift</CardTitle></CardHeader><CardContent className="space-y-4">
            {firstShift ? <><p className="text-sm text-amber-700">First shift only: a POS manager must establish the initial balances.</p>
              <div className="grid gap-3 sm:grid-cols-2"><div><Label>Opening Cash</Label><Input type="number" min="0" value={cash} onChange={(e) => setCash(e.target.value)} /></div><div><Label>Opening M-Pesa</Label><Input type="number" min="0" value={mpesa} onChange={(e) => setMpesa(e.target.value)} /></div></div></>
              : <div className="grid gap-3 sm:grid-cols-2"><div className="rounded border p-3"><p className="text-xs text-muted-foreground">Opening Cash</p><p className="font-semibold">{money(defaults.cash)}</p></div><div className="rounded border p-3"><p className="text-xs text-muted-foreground">Opening M-Pesa</p><p className="font-semibold">{money(defaults.mpesa)}</p></div></div>}
            <Button onClick={openShift} disabled={busy || !!setupError || !can(staff, 'cashier:manage')}><PlayCircle className="mr-2 h-4 w-4" />{busy ? 'Opening…' : 'Open my shift'}</Button>
          </CardContent></Card>
        </> : <>
          <Card><CardContent className="flex flex-wrap items-center justify-between gap-3 pt-4"><div><p className="text-xs text-muted-foreground">Assigned cashier</p><p className="font-semibold">{session.openedBy?.name || 'Unknown'}</p></div><Badge>{isShiftCashier ? 'Your shift' : 'Shift in progress'}</Badge></CardContent></Card>
          {session.reviewHistory?.at(-1)?.action === 'rejected' && <Card className="border-red-200 bg-red-50"><CardContent className="pt-4 text-sm text-red-800"><strong>Returned for correction:</strong> {session.reviewHistory.at(-1).reason}<p>Update the declaration and check balance again.</p></CardContent></Card>}
          {!isShiftCashier ? <Card className="border-amber-200 bg-amber-50"><CardContent className="space-y-3 pt-4 text-sm text-amber-800"><div className="flex gap-2"><Lock className="h-4 w-4" />Wait until this cashier closes the shift.</div>{can(staff, 'cashier:manage') && <div className="space-y-2 border-t border-amber-200 pt-3"><Label>Emergency takeover reason</Label><Input value={takeoverReason} onChange={(e) => setTakeoverReason(e.target.value)} placeholder="Required and permanently audited" /><Button variant="destructive" onClick={takeOver} disabled={busy || !takeoverReason.trim()}>Take over shift</Button></div>}</CardContent></Card> : <>
            <Card><CardHeader><CardTitle className="text-base">Declare closing balances</CardTitle></CardHeader><CardContent className="space-y-4"><div className="grid gap-3 sm:grid-cols-2"><div><Label>Physical cash counted</Label><Input type="number" min="0" value={cash} onChange={changeBalance(setCash)} /></div><div><Label>Physical M-Pesa balance</Label><Input type="number" min="0" value={mpesa} onChange={changeBalance(setMpesa)} /></div></div><div className="grid gap-3 border-t pt-4 sm:grid-cols-2"><div><Label>Cash reserve carried forward</Label><Input type="number" min="0" max={counted.cash} value={cashReserve} onChange={changeBalance(setCashReserve)} /><p className="mt-1 text-xs text-muted-foreground">Previous reserve is prefilled. Reduce it when the future sale is recorded.</p></div><div><Label>M-Pesa reserve carried forward</Label><Input type="number" min="0" max={counted.mpesa} value={mpesaReserve} onChange={changeBalance(setMpesaReserve)} /><p className="mt-1 text-xs text-muted-foreground">Reserved money is excluded from today&apos;s recorded balance.</p></div></div>{invalidReserve && <p className="flex items-center gap-2 text-sm text-red-600"><AlertTriangle className="h-4 w-4" />Reserve cannot exceed the corresponding physical balance.</p>}</CardContent></Card>
            {preview && <ClosingResult result={preview} tolerance={tolerance} />}
            {unpaid.length > 0 && <Card><CardHeader><CardTitle className="text-base">Unpaid non-credit sales to declare</CardTitle></CardHeader><CardContent className="space-y-3">{unpaid.map((sale) => <div key={sale.saleId} className="rounded border p-3"><div className="mb-2 flex justify-between gap-3 text-sm"><span>{sale.saleId}</span><strong>{money(sale.totalAmount)}</strong></div><Input placeholder="Required reason payment is still unconfirmed" value={reasons[sale.saleId] || ''} onChange={(e) => setReasons((current) => ({ ...current, [sale.saleId]: e.target.value }))} /></div>)}</CardContent></Card>}
            <Card><CardHeader><CardTitle className="text-base">Notes</CardTitle></CardHeader><CardContent><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} /></CardContent></Card>
            {needsApproval && <p className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">This variance requires a separate Manager or Owner review. Submit the shift to the review queue.</p>}
            <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={checkBalance} disabled={busy || counted.cash < 0 || counted.mpesa < 0 || invalidReserve}><CheckCircle2 className="mr-2 h-4 w-4" />{busy ? 'Checking…' : 'Check balance'}</Button><Button onClick={closeShift} disabled={busy || !preview || counted.cash < 0 || counted.mpesa < 0 || invalidReserve || unpaid.some((sale) => !(reasons[sale.saleId] || '').trim())}>{busy ? 'Saving…' : needsApproval ? 'Submit for review' : 'Close shift'}</Button></div>
          </>}
        </>}
        <Button variant="ghost" size="sm" onClick={load} disabled={busy}><RefreshCw className="mr-2 h-4 w-4" />Refresh</Button>
      </div>}
    </DialogContent>
  </Dialog>
}
