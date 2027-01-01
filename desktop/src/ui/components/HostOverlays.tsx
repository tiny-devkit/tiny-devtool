import React, { useEffect, useMemo, useRef, useState } from 'react'
import type {
  DesktopHostDialogRequest,
  DesktopHostPickerRequest,
  DesktopHostPickerResult,
  DesktopHostToastNotice,
} from '../../shared/protocol'

const WHEEL_ITEM_HEIGHT = 40

const REGION_DATA: Record<string, Record<string, string[]>> = {
  北京市: { 北京市: ['东城区', '西城区', '朝阳区', '海淀区', '丰台区', '石景山区', '通州区', '昌平区'] },
  上海市: { 上海市: ['黄浦区', '徐汇区', '长宁区', '静安区', '普陀区', '虹口区', '杨浦区', '浦东新区', '闵行区'] },
  天津市: { 天津市: ['和平区', '河东区', '河西区', '南开区', '河北区', '红桥区', '滨海新区'] },
  重庆市: { 重庆市: ['渝中区', '江北区', '南岸区', '沙坪坝区', '九龙坡区', '渝北区'] },
  广东省: {
    广州市: ['天河区', '越秀区', '海珠区', '荔湾区', '白云区', '番禺区', '黄埔区'],
    深圳市: ['南山区', '福田区', '罗湖区', '宝安区', '龙岗区', '龙华区', '光明区'],
    珠海市: ['香洲区', '斗门区', '金湾区'],
    佛山市: ['禅城区', '南海区', '顺德区'],
  },
  浙江省: {
    杭州市: ['西湖区', '上城区', '拱墅区', '滨江区', '余杭区', '萧山区'],
    宁波市: ['海曙区', '江北区', '鄞州区', '镇海区'],
    温州市: ['鹿城区', '龙湾区', '瓯海区'],
  },
  江苏省: {
    南京市: ['玄武区', '秦淮区', '建邺区', '鼓楼区', '江宁区'],
    苏州市: ['姑苏区', '吴中区', '相城区', '工业园区', '昆山市'],
  },
  四川省: {
    成都市: ['锦江区', '青羊区', '金牛区', '武侯区', '成华区', '高新区'],
  },
  湖北省: {
    武汉市: ['江岸区', '江汉区', '武昌区', '洪山区', '汉阳区'],
  },
}

function labelForOption(item: unknown, rangeKey?: string): string {
  if (item && typeof item === 'object' && rangeKey) {
    return String((item as Record<string, unknown>)[rangeKey] ?? '')
  }
  return String(item ?? '')
}

function clampIndex(idx: unknown, len: number): number {
  const n = Math.floor(Number(idx) || 0)
  if (len <= 0) return 0
  return Math.max(0, Math.min(len - 1, n))
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function parseTimeMinutes(raw: unknown, fallback: number): number {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(raw || '').trim())
  if (!m) return fallback
  const hh = Math.max(0, Math.min(23, Number(m[1])))
  const mm = Math.max(0, Math.min(59, Number(m[2])))
  return hh * 60 + mm
}

function parseDateTuple(raw: unknown, fallback: [number, number, number]): [number, number, number] {
  const str = String(raw || '').trim()
  if (!str) return fallback
  const parts = str.split('-').map((p) => Number(p))
  const y = Number.isFinite(parts[0]) && parts[0]! > 0 ? parts[0]! : fallback[0]
  const m = Number.isFinite(parts[1]) && parts[1]! >= 1 && parts[1]! <= 12 ? parts[1]! : fallback[1]
  const maxD = new Date(y, m, 0).getDate()
  const d = Number.isFinite(parts[2]) && parts[2]! >= 1 ? Math.min(maxD, parts[2]!) : fallback[2]
  return [y, m, d]
}

/**
 * WeChat / WeUI style single-column wheel picker with mouse drag, wheel scroll,
 * scroll-snap centering, and click-to-select.
 */
function WheelColumn({
  items,
  selectedIndex,
  onSelect,
}: {
  items: string[]
  selectedIndex: number
  onSelect: (index: number) => void
}) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const dragStateRef = useRef<{ active: boolean; startY: number; startTop: number; moved: boolean }>({
    active: false,
    startY: 0,
    startTop: 0,
    moved: false,
  })
  const programmaticRef = useRef(false)
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clamped = clampIndex(selectedIndex, items.length)

  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const targetTop = clamped * WHEEL_ITEM_HEIGHT
    if (Math.abs(el.scrollTop - targetTop) > 1) {
      programmaticRef.current = true
      el.scrollTop = targetTop
      requestAnimationFrame(() => {
        programmaticRef.current = false
      })
    }
  }, [clamped, items.length])

  useEffect(() => () => {
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current)
  }, [])

  const commitFromScroll = (smoothSnap: boolean) => {
    const el = listRef.current
    if (!el || items.length === 0) return
    const nextIdx = clampIndex(Math.round(el.scrollTop / WHEEL_ITEM_HEIGHT), items.length)
    if (smoothSnap) {
      const targetTop = nextIdx * WHEEL_ITEM_HEIGHT
      if (Math.abs(el.scrollTop - targetTop) > 0.5) {
        programmaticRef.current = true
        el.scrollTo({ top: targetTop, behavior: 'smooth' })
        setTimeout(() => {
          programmaticRef.current = false
        }, 160)
      }
    }
    if (nextIdx !== clamped) {
      onSelect(nextIdx)
    }
  }

  const handleScroll = () => {
    if (programmaticRef.current) return
    const el = listRef.current
    if (!el || items.length === 0) return
    const nextIdx = clampIndex(Math.round(el.scrollTop / WHEEL_ITEM_HEIGHT), items.length)
    if (nextIdx !== clamped) {
      onSelect(nextIdx)
    }
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current)
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null
      commitFromScroll(true)
    }, 110)
  }

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !listRef.current) return
    dragStateRef.current = {
      active: true,
      startY: e.clientY,
      startTop: listRef.current.scrollTop,
      moved: false,
    }
    const onMove = (ev: MouseEvent) => {
      if (!dragStateRef.current.active || !listRef.current) return
      const dy = ev.clientY - dragStateRef.current.startY
      if (Math.abs(dy) > 3) dragStateRef.current.moved = true
      listRef.current.scrollTop = dragStateRef.current.startTop - dy
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (!dragStateRef.current.active) return
      dragStateRef.current.active = false
      if (dragStateRef.current.moved) {
        commitFromScroll(true)
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const handleItemClick = (idx: number) => {
    if (dragStateRef.current.moved) {
      dragStateRef.current.moved = false
      return
    }
    const el = listRef.current
    if (el) {
      programmaticRef.current = true
      el.scrollTo({ top: idx * WHEEL_ITEM_HEIGHT, behavior: 'smooth' })
      setTimeout(() => {
        programmaticRef.current = false
      }, 180)
    }
    if (idx !== clamped) {
      onSelect(idx)
    }
  }

  return (
    <div
      ref={listRef}
      className="td-weui-wheel-col"
      onScroll={handleScroll}
      onMouseDown={handleMouseDown}
    >
      <div className="td-weui-wheel-spacer" />
      {items.map((label, idx) => (
        <div
          key={`${idx}-${label}`}
          role="option"
          aria-selected={idx === clamped}
          className={idx === clamped ? 'td-weui-wheel-item is-selected' : 'td-weui-wheel-item'}
          onClick={() => handleItemClick(idx)}
        >
          {label}
        </div>
      ))}
      <div className="td-weui-wheel-spacer" />
    </div>
  )
}

export function HostPickerSheet({
  request,
  onResolve,
  onColumnChange,
}: {
  request: DesktopHostPickerRequest
  onResolve: (result: DesktopHostPickerResult) => void
  onColumnChange: (sessionId: string, column: number, value: number) => void
}) {
  const mode = request.mode || 'selector'
  const fields = request.fields || 'day'

  const [selectorIdx, setSelectorIdx] = useState(() => clampIndex(request.value, request.range?.length ?? 0))
  const [multiIdx, setMultiIdx] = useState<number[]>(() => {
    const cols = Array.isArray(request.range) ? request.range : []
    const vals = Array.isArray(request.value) ? request.value : []
    return cols.map((col, i) => clampIndex(vals[i], Array.isArray(col) ? col.length : 0))
  })

  const startMins = useMemo(() => parseTimeMinutes(request.start, 0), [request.start])
  const endMins = useMemo(() => Math.max(startMins, parseTimeMinutes(request.end, 23 * 60 + 59)), [request.end, startMins])

  const [timeState, setTimeState] = useState<[number, number]>(() => {
    const mins = Math.max(startMins, Math.min(endMins, parseTimeMinutes(request.value, 12 * 60)))
    return [Math.floor(mins / 60), mins % 60]
  })

  const minDate = useMemo(() => parseDateTuple(request.start, [1970, 1, 1]), [request.start])
  const maxDate = useMemo(() => parseDateTuple(request.end, [2050, 12, 31]), [request.end])
  const [dateParts, setDateParts] = useState<[number, number, number]>(() => {
    const now = new Date()
    const [y, m, d] = parseDateTuple(request.value, [now.getFullYear(), now.getMonth() + 1, now.getDate()])
    const cy = Math.max(minDate[0], Math.min(maxDate[0], y))
    const minM = cy === minDate[0] ? minDate[1] : 1
    const maxM = cy === maxDate[0] ? maxDate[1] : 12
    const cm = fields === 'year' ? 1 : Math.max(minM, Math.min(maxM, m))
    const maxDim = new Date(cy, cm, 0).getDate()
    const minD = cy === minDate[0] && cm === minDate[1] ? minDate[2] : 1
    const maxD = cy === maxDate[0] && cm === maxDate[1] ? Math.min(maxDim, maxDate[2]) : maxDim
    const cd = fields === 'day' ? Math.max(minD, Math.min(maxD, d)) : 1
    return [cy, cm, cd]
  })

  const [regionVal, setRegionVal] = useState<[string, string, string]>(() => {
    const arr = Array.isArray(request.value) ? request.value.map(String) : []
    const provinces = Object.keys(REGION_DATA)
    const p = arr[0] && REGION_DATA[arr[0]] ? arr[0] : provinces[0]!
    const cities = Object.keys(REGION_DATA[p]!)
    const c = arr[1] && REGION_DATA[p]![arr[1]] ? arr[1] : cities[0]!
    const dists = REGION_DATA[p]![c]!
    const d = arr[2] && dists.includes(arr[2]) ? arr[2] : dists[0]!
    return [p, c, d]
  })

  useEffect(() => {
    if (mode === 'selector') {
      setSelectorIdx(clampIndex(request.value, request.range?.length ?? 0))
    } else if (mode === 'multiSelector') {
      const cols = Array.isArray(request.range) ? request.range : []
      const vals = Array.isArray(request.value) ? request.value : multiIdx
      setMultiIdx(cols.map((col, i) => clampIndex(vals[i], Array.isArray(col) ? col.length : 0)))
    }
  }, [request.range, request.value, mode])

  const confirm = () => {
    if (mode === 'selector') {
      onResolve({ status: 'ok', value: selectorIdx })
      return
    }
    if (mode === 'multiSelector') {
      onResolve({ status: 'ok', value: multiIdx })
      return
    }
    if (mode === 'time') {
      onResolve({ status: 'ok', value: `${pad2(timeState[0])}:${pad2(timeState[1])}` })
      return
    }
    if (mode === 'date') {
      const [y, m, d] = dateParts
      const formatted = fields === 'year'
        ? `${y}`
        : fields === 'month'
          ? `${y}-${pad2(m)}`
          : `${y}-${pad2(m)}-${pad2(d)}`
      onResolve({ status: 'ok', value: formatted })
      return
    }
    if (mode === 'region') {
      const out = request.level === 'province'
        ? [regionVal[0]]
        : request.level === 'city'
          ? [regionVal[0], regionVal[1]]
          : [...regionVal]
      onResolve({ status: 'ok', value: out })
      return
    }
    onResolve({ status: 'cancel' })
  }

  // Time column options bounded by [start, end]
  const startHour = Math.floor(startMins / 60)
  const endHour = Math.floor(endMins / 60)
  const hourList = Array.from({ length: Math.max(1, endHour - startHour + 1) }, (_, i) => startHour + i)
  const minMinute = timeState[0] === startHour ? startMins % 60 : 0
  const maxMinute = timeState[0] === endHour ? endMins % 60 : 59
  const minuteList = Array.from({ length: Math.max(1, maxMinute - minMinute + 1) }, (_, i) => minMinute + i)

  // Date column options bounded by [minDate, maxDate]
  const yearList = Array.from({ length: Math.max(1, maxDate[0] - minDate[0] + 1) }, (_, i) => minDate[0] + i)
  const minMonth = dateParts[0] === minDate[0] ? minDate[1] : 1
  const maxMonth = dateParts[0] === maxDate[0] ? maxDate[1] : 12
  const monthList = Array.from({ length: Math.max(1, maxMonth - minMonth + 1) }, (_, i) => minMonth + i)
  const daysInMonth = new Date(dateParts[0], dateParts[1], 0).getDate()
  const minDay = dateParts[0] === minDate[0] && dateParts[1] === minDate[1] ? minDate[2] : 1
  const maxDay = dateParts[0] === maxDate[0] && dateParts[1] === maxDate[1]
    ? Math.min(daysInMonth, maxDate[2])
    : daysInMonth
  const dayList = Array.from({ length: Math.max(1, maxDay - minDay + 1) }, (_, i) => minDay + i)

  // Region columns
  const provinces = request.customItem ? [request.customItem, ...Object.keys(REGION_DATA)] : Object.keys(REGION_DATA)
  const activeProv = REGION_DATA[regionVal[0]] ? regionVal[0] : Object.keys(REGION_DATA)[0]!
  const cities = request.customItem
    ? [request.customItem, ...Object.keys(REGION_DATA[activeProv]!)]
    : Object.keys(REGION_DATA[activeProv]!)
  const activeCity = REGION_DATA[activeProv]![regionVal[1]] ? regionVal[1] : Object.keys(REGION_DATA[activeProv]!)[0]!
  const districts = request.customItem
    ? [request.customItem, ...(REGION_DATA[activeProv]![activeCity] ?? [])]
    : (REGION_DATA[activeProv]![activeCity] ?? [])

  return (
    <div className="td-host-sheet-backdrop" onClick={() => onResolve({ status: 'cancel' })}>
      <div className="td-host-picker-panel" onClick={(e) => e.stopPropagation()}>
        <div className="td-host-picker-header">
          <button type="button" className="td-host-picker-cancel" onClick={() => onResolve({ status: 'cancel' })}>
            取消
          </button>
          <span className="td-host-picker-title">{request.headerText || ''}</span>
          <button type="button" className="td-host-picker-confirm" onClick={confirm}>
            确定
          </button>
        </div>

        <div className="td-host-picker-body">
          <div className="td-weui-wheel-indicator" aria-hidden="true" />
          <div className="td-weui-wheel-mask" aria-hidden="true" />

          {mode === 'selector' ? (
            <WheelColumn
              items={(request.range ?? []).map((item) => labelForOption(item, request.rangeKey))}
              selectedIndex={selectorIdx}
              onSelect={setSelectorIdx}
            />
          ) : null}

          {mode === 'multiSelector' ? (
            (Array.isArray(request.range) ? request.range : []).map((col, colIdx) => {
              const items = Array.isArray(col) ? col.map((item) => labelForOption(item, request.rangeKey)) : []
              return (
                <WheelColumn
                  key={colIdx}
                  items={items}
                  selectedIndex={multiIdx[colIdx] ?? 0}
                  onSelect={(rowIdx) => {
                    const next = [...multiIdx]
                    next[colIdx] = rowIdx
                    setMultiIdx(next)
                    if (request.sessionId) {
                      onColumnChange(request.sessionId, colIdx, rowIdx)
                    }
                  }}
                />
              )
            })
          ) : null}

          {mode === 'time' ? (
            <>
              <WheelColumn
                items={hourList.map((h) => `${pad2(h)}时`)}
                selectedIndex={Math.max(0, hourList.indexOf(timeState[0]))}
                onSelect={(idx) => {
                  const h = hourList[idx] ?? startHour
                  const lo = h === startHour ? startMins % 60 : 0
                  const hi = h === endHour ? endMins % 60 : 59
                  setTimeState([h, Math.max(lo, Math.min(hi, timeState[1]))])
                }}
              />
              <WheelColumn
                items={minuteList.map((m) => `${pad2(m)}分`)}
                selectedIndex={Math.max(0, minuteList.indexOf(timeState[1]))}
                onSelect={(idx) => {
                  const m = minuteList[idx] ?? minMinute
                  setTimeState([timeState[0], m])
                }}
              />
            </>
          ) : null}

          {mode === 'date' ? (
            <>
              <WheelColumn
                items={yearList.map((y) => `${y}年`)}
                selectedIndex={Math.max(0, yearList.indexOf(dateParts[0]))}
                onSelect={(idx) => {
                  const y = yearList[idx] ?? minDate[0]
                  const loM = y === minDate[0] ? minDate[1] : 1
                  const hiM = y === maxDate[0] ? maxDate[1] : 12
                  const m = fields === 'year' ? 1 : Math.max(loM, Math.min(hiM, dateParts[1]))
                  const dim = new Date(y, m, 0).getDate()
                  const loD = y === minDate[0] && m === minDate[1] ? minDate[2] : 1
                  const hiD = y === maxDate[0] && m === maxDate[1] ? Math.min(dim, maxDate[2]) : dim
                  const d = fields === 'day' ? Math.max(loD, Math.min(hiD, dateParts[2])) : 1
                  setDateParts([y, m, d])
                }}
              />
              {fields !== 'year' ? (
                <WheelColumn
                  items={monthList.map((m) => `${pad2(m)}月`)}
                  selectedIndex={Math.max(0, monthList.indexOf(dateParts[1]))}
                  onSelect={(idx) => {
                    const m = monthList[idx] ?? minMonth
                    const y = dateParts[0]
                    const dim = new Date(y, m, 0).getDate()
                    const loD = y === minDate[0] && m === minDate[1] ? minDate[2] : 1
                    const hiD = y === maxDate[0] && m === maxDate[1] ? Math.min(dim, maxDate[2]) : dim
                    const d = fields === 'day' ? Math.max(loD, Math.min(hiD, dateParts[2])) : 1
                    setDateParts([y, m, d])
                  }}
                />
              ) : null}
              {fields === 'day' ? (
                <WheelColumn
                  items={dayList.map((d) => `${pad2(d)}日`)}
                  selectedIndex={Math.max(0, dayList.indexOf(dateParts[2]))}
                  onSelect={(idx) => {
                    const d = dayList[idx] ?? minDay
                    setDateParts([dateParts[0], dateParts[1], d])
                  }}
                />
              ) : null}
            </>
          ) : null}

          {mode === 'region' ? (
            <>
              <WheelColumn
                items={provinces}
                selectedIndex={Math.max(0, provinces.indexOf(regionVal[0]))}
                onSelect={(idx) => {
                  const p = provinces[idx] ?? provinces[0]!
                  const nextC = REGION_DATA[p] ? Object.keys(REGION_DATA[p]!)[0]! : p
                  const nextD = REGION_DATA[p]?.[nextC]?.[0] ?? nextC
                  setRegionVal([p, nextC, nextD])
                }}
              />
              {request.level !== 'province' ? (
                <WheelColumn
                  items={cities}
                  selectedIndex={Math.max(0, cities.indexOf(regionVal[1]))}
                  onSelect={(idx) => {
                    const c = cities[idx] ?? cities[0]!
                    const nextD = REGION_DATA[activeProv]?.[c]?.[0] ?? c
                    setRegionVal([regionVal[0], c, nextD])
                  }}
                />
              ) : null}
              {request.level !== 'province' && request.level !== 'city' ? (
                <WheelColumn
                  items={districts}
                  selectedIndex={Math.max(0, districts.indexOf(regionVal[2]))}
                  onSelect={(idx) => {
                    const d = districts[idx] ?? districts[0]!
                    setRegionVal([regionVal[0], regionVal[1], d])
                  }}
                />
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function HostDialogOverlay({
  dialog,
  onResolve,
}: {
  dialog: DesktopHostDialogRequest
  onResolve: (result: Record<string, unknown>) => void
}) {
  if (dialog.kind === 'actionSheet') {
    return (
      <div className="td-host-sheet-backdrop" onClick={() => onResolve({ cancel: true })}>
        <div className="td-host-actionsheet" onClick={(e) => e.stopPropagation()}>
          {dialog.alertText ? <div className="td-host-as-alert">{dialog.alertText}</div> : null}
          {dialog.itemList.map((item, idx) => (
            <button
              key={idx}
              type="button"
              className="td-host-as-btn"
              style={dialog.itemColor ? { color: dialog.itemColor } : undefined}
              onClick={() => onResolve({ tapIndex: idx })}
            >
              {item}
            </button>
          ))}
          <button type="button" className="td-host-as-btn td-host-as-cancel" onClick={() => onResolve({ cancel: true })}>
            取消
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="td-host-modal-backdrop">
      <div className="td-host-modal-card">
        {dialog.title ? <div className="td-host-modal-title">{dialog.title}</div> : null}
        <div className="td-host-modal-content">{dialog.content}</div>
        <div className="td-host-modal-actions">
          {dialog.showCancel ? (
            <button
              type="button"
              className="td-host-modal-btn"
              style={dialog.cancelColor ? { color: dialog.cancelColor } : undefined}
              onClick={() => onResolve({ confirm: false, cancel: true })}
            >
              {dialog.cancelText || '取消'}
            </button>
          ) : null}
          <button
            type="button"
            className="td-host-modal-btn td-host-modal-confirm"
            style={dialog.confirmColor ? { color: dialog.confirmColor } : undefined}
            onClick={() => onResolve({ confirm: true, cancel: false })}
          >
            {dialog.confirmText || '确定'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function HostToastOverlay({ toast }: { toast: DesktopHostToastNotice }) {
  if (toast.kind === 'hide') return null
  return (
    <div className={toast.mask ? 'td-host-toast-wrap is-mask' : 'td-host-toast-wrap'}>
      <div className="td-host-toast-box">
        {toast.kind === 'loading' ? <span className="td-host-toast-spinner" /> : null}
        {toast.kind === 'toast' && toast.icon === 'success' ? <span className="td-host-toast-icon">✓</span> : null}
        {toast.kind === 'toast' && toast.icon === 'error' ? <span className="td-host-toast-icon">✕</span> : null}
        <span className="td-host-toast-text">{toast.title || (toast.kind === 'loading' ? '加载中' : '')}</span>
      </div>
    </div>
  )
}

/**
 * WeChat / iOS / Android Tiny Explorer style bottom action sheet opened by tapping the
 * capsule `•••` button (1:1 alignment with `TinyProgramView.swift` & `TinyProgramView.kt`).
 */
export function HostCapsuleSheet({
  appName,
  currentPage,
  tracing,
  shareEnabled,
  safeBottom,
  onClose,
  onOpenAbout,
  onReload,
  onGoHome,
  onCopyPath,
  onToggleTrace,
  onShare,
}: {
  appName: string
  currentPage: string
  tracing: boolean
  shareEnabled: boolean
  safeBottom: number
  onClose: () => void
  onOpenAbout: () => void
  onReload: () => void
  onGoHome: () => void
  onCopyPath: () => void
  onToggleTrace: () => void
  onShare: (kind: 'appMessage' | 'timeline') => void
}) {
  return (
    <div className="td-host-sheet-backdrop" onClick={onClose}>
      <div
        className="td-capsule-sheet"
        role="dialog"
        aria-label="胶囊菜单"
        onClick={(e) => e.stopPropagation()}
      >
        <button type="button" className="td-capsule-sheet-head" onClick={onOpenAbout}>
          <span className="td-capsule-sheet-badge" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
              <path d="M12 2.5l2.1 5.6 5.9 2.1-5.9 2.1L12 18l-2.1-5.7-5.9-2.1 5.9-2.1L12 2.5zm6.5 12.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1 1-2.5z" />
            </svg>
          </span>
          <span className="td-capsule-sheet-meta">
            <strong className="td-capsule-sheet-name">{appName}</strong>
            <span className="td-capsule-sheet-path">{currentPage || 'index'}</span>
          </span>
          <span className="td-capsule-sheet-about">
            关于
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 3.5L10.5 8 6 12.5" />
            </svg>
          </span>
        </button>

        <div className="td-capsule-sheet-divider" />

        <div className="td-capsule-sheet-row">
          <button type="button" className="td-capsule-tile" onClick={onReload}>
            <span className="td-capsule-tile-icon">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </span>
            <span className="td-capsule-tile-label">重新进入</span>
          </button>

          <button type="button" className="td-capsule-tile" onClick={onGoHome}>
            <span className="td-capsule-tile-icon">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 10.5L12 3l9 7.5" />
                <path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5" />
                <path d="M9.5 21v-6h5v6" />
              </svg>
            </span>
            <span className="td-capsule-tile-label">回到首页</span>
          </button>

          <button type="button" className="td-capsule-tile" onClick={onCopyPath}>
            <span className="td-capsule-tile-icon">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93" />
                <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.07" />
              </svg>
            </span>
            <span className="td-capsule-tile-label">复制路径</span>
          </button>

          <button type="button" className="td-capsule-tile" onClick={onToggleTrace}>
            <span
              className="td-capsule-tile-icon"
              style={{ color: tracing ? '#d93025' : '#7359eb' }}
            >
              {tracing ? (
                <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
                  <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" strokeWidth="1.9" />
                  <rect x="8.5" y="8.5" width="7" height="7" rx="1.4" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12h3.5l2.2-6 3.6 12 2.5-6H21" />
                </svg>
              )}
            </span>
            <span className="td-capsule-tile-label">{tracing ? '停止录制' : '性能录制'}</span>
          </button>
        </div>

        {shareEnabled ? (
          <>
            <div className="td-capsule-sheet-divider td-capsule-sheet-divider--inset" />
            <div className="td-capsule-sheet-row td-capsule-sheet-row--secondary">
              <button type="button" className="td-capsule-tile" onClick={() => onShare('appMessage')}>
                <span className="td-capsule-tile-icon" style={{ color: '#07c160' }}>
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
                  </svg>
                </span>
                <span className="td-capsule-tile-label">发送给朋友</span>
              </button>

              <button type="button" className="td-capsule-tile" onClick={() => onShare('timeline')}>
                <span className="td-capsule-tile-icon" style={{ color: '#07c160' }}>
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 3a9 9 0 0 0 4.5 7.8M21 12a9 9 0 0 0-7.8 4.5M12 21a9 9 0 0 0-4.5-7.8M3 12a9 9 0 0 0 7.8-4.5" />
                  </svg>
                </span>
                <span className="td-capsule-tile-label">分享朋友圈</span>
              </button>
            </div>
          </>
        ) : null}

        <button
          type="button"
          className="td-capsule-sheet-cancel"
          style={{ paddingBottom: Math.max(0, safeBottom) }}
          onClick={onClose}
        >
          取消
        </button>
      </div>
    </div>
  )
}

/**
 * Compact "关于小程序" bottom sheet matching iOS & Android Tiny Explorer.
 */
export function HostAboutSheet({
  appName,
  appId,
  totalPages,
  currentPage,
  firstPage,
  activeRenderer,
  safeBottom,
  onClose,
}: {
  appName: string
  appId: string
  totalPages: number
  currentPage: string
  firstPage: string
  activeRenderer: string
  safeBottom: number
  onClose: () => void
}) {
  return (
    <div className="td-host-sheet-backdrop" onClick={onClose}>
      <div
        className="td-about-sheet"
        role="dialog"
        aria-label="关于小程序"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="td-about-sheet-head">
          <strong>关于小程序</strong>
        </div>

        <div className="td-about-sheet-body">
          <div className="td-about-card">
            <div className="td-about-row"><span>名称</span><span>{appName}</span></div>
            <div className="td-about-row"><span>AppID</span><span className="td-mono">{appId}</span></div>
            <div className="td-about-row"><span>页面总数</span><span>{totalPages}</span></div>
            <div className="td-about-row"><span>当前页面</span><span className="td-mono">{currentPage || firstPage || '—'}</span></div>
            <div className="td-about-row"><span>默认首页</span><span className="td-mono">{firstPage || '—'}</span></div>
          </div>

          <div className="td-about-card">
            <div className="td-about-row"><span>引擎</span><span>Tiny (glass-easel)</span></div>
            <div className="td-about-row"><span>逻辑层</span><span>Electron V8</span></div>
            <div className="td-about-row">
              <span>当前渲染</span>
              <span>{activeRenderer === 'skyline' ? 'Flutter Skyline (TSNO v1)' : 'WebView (Guest)'}</span>
            </div>
          </div>
        </div>

        <button
          type="button"
          className="td-capsule-sheet-cancel"
          style={{ paddingBottom: Math.max(0, safeBottom) }}
          onClick={onClose}
        >
          关闭
        </button>
      </div>
    </div>
  )
}
