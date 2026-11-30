import { memo, useMemo, Fragment } from 'react'
import { useStore } from '../store'
import { useVirtualRows } from '../hooks/useVirtualRows'
import { escapeHtml } from '@shared/query'
import type { MaterialRow } from '@shared/types'
import { sanitizeAttachmentHtml } from '../sanitize'
import { rowActivateOnKey } from '../a11y'
import { OA_ORIGIN } from '@shared/constants'
import { Button, Icon } from 'animal-island-ui'
import { NoDataState } from './NoDataState'

// 空值兜底显示「—」（对齐用户脚本 v4.1）
const v = (x: any) => (x === undefined || x === null || x === '') ? '—' : escapeHtml(String(x))

/**
 * 1.0.42 性能优化：与 MaterialTable 同理 —— 无 props、数据全走 store，
 * memo 之后不再被父组件的无关重渲染（在输入框打字、切 Tab、换主题等）连带重渲染整表。
 */
export const BomTable = memo(function BomTable() {
  const t = useStore(s => s.t)
  const bomData = useStore(s => s.bomData)
  const bomQueried = useStore(s => s.bomQueried)
  const bomFiltered = useStore(s => s.bomFiltered)
  const searchBom = useStore(s => s.searchBom)
  const searchFile = useStore(s => s.searchFile)
  const exportCSV = useStore(s => s.exportBomCSV)
  // 1.0.54：BOM 组件描述 AI 译文（与物料结果页同一套能力：翻译 / 取消 / 原文切换）
  const descState = useStore(s => s.descTrans.bom)
  const translateDescs = useStore(s => s.translateDescs)
  const toggleDescVisible = useStore(s => s.toggleDescVisible)
  const clearDescError = useStore(s => s.clearDescError)
  // 行展开状态持久化到 store：切换 tab 后仍能保留展开行与按钮点击事件
  const expandedKeys = useStore(s => s.bomExpandedKeys)
  const toggle = useStore(s => s.toggleBomExpanded)

  // 1.0.79 行虚拟化：平坦条目 = 数据行 +（展开时）详情行（展开键沿用原数组的数字下标）
  const flatItems = useMemo(() => {
    const out: { type: 'data' | 'expand'; row: MaterialRow; index: number; key: number | string }[] = []
    bomFiltered.forEach((row, index) => {
      out.push({ type: 'data', row, index, key: index })
      if (expandedKeys.has(index)) out.push({ type: 'expand', row, index, key: `${index}-expand` })
    })
    return out
  }, [bomFiltered, expandedKeys])
  const { parentRef, virtualizer } = useVirtualRows({
    items: flatItems,
    getKey: (item) => item.key,
    estimateSize: (item) => item.type === 'expand' ? 132 : 36,
  })
  const virtualItems = virtualizer.getVirtualItems()
  const padTop = virtualItems.length ? virtualItems[0].start : 0
  const padBottom = virtualItems.length ? virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1].end : 0

  // 1.0.75：查过 BOM 但 0 条 → NO DATA；从未查询 → 保留 PLM 引导语
  if (!bomData.length) return bomQueried
    ? <NoDataState />
    : <div className="empty-box" dangerouslySetInnerHTML={{ __html: t('emptyBom') }} />
  if (!bomFiltered.length) return <div className="empty-box">{t('emptyFiltered')}</div>

  // 翻译按钮三态（与 MaterialTable 一致）：有待译 → 可点开始；翻译中 → 仍可点（再次点击弹取消确认，
  // 不能置 disabled，否则 click 不派发）；全部译过 → 禁用。
  const hasPendingDesc = bomFiltered.some((r: MaterialRow) => {
    const d = String(r.COMPONENT_ITEM_DESC ?? '').trim()
    return !!d && !descState.map[d]
  })

  return (
    <div>
      <div className="count-line">
        <span>{t('countBom', { f: bomFiltered.length, s: bomData.length })}</span>
        <div className="count-actions">
          {/* 翻译失败 / 超时常驻提示（1.0.67）：与物料结果页一致，点一下可关闭 */}
          {descState.lastError && (
            <span
              className="mq-translate-hint"
              title={`${descState.lastError}（${t('translateHintDismiss')}）`}
              onClick={() => clearDescError('bom')}
            >
              {descState.lastError}
            </span>
          )}
          {/* 翻译物料描述（1.0.54）：与物料结果页同一套能力。loading 期间按钮仍可点击
              （.mq-translate-btn 覆盖库 pointer-events:none 且不置 disabled），
              再次点击 = 取消剩余批次。仅当还有未翻译的描述时可点。 */}
          <Button
            type="default"
            size="small"
            className="mq-translate-btn"
            loading={descState.translating}
            disabled={!descState.translating && !hasPendingDesc}
            onClick={() => void translateDescs('bom')}
          >
            {descState.translating
              ? t('translatingN', { i: descState.progress?.done ?? 0, n: descState.progress?.total ?? 0 })
              : t('translateDesc')}
          </Button>
          {/* 已有译文时才出现「显示原文 / 显示译文」切换；导出 CSV 跟随当前显隐 */}
          {bomFiltered.some((r: MaterialRow) => descState.map[String(r.COMPONENT_ITEM_DESC ?? '')]) && (
            <Button type="default" size="small" onClick={() => toggleDescVisible('bom')}>
              {descState.visible ? t('descShowOriginal') : t('descShowTranslated')}
            </Button>
          )}
          {/* 与 MaterialTable 的导出按钮同源：统一改用库 <Button>，不再自建 .mq-mini-btn */}
          <Button type="default" size="small" onClick={exportCSV}>{t('exportCsv')}</Button>
        </div>
      </div>
      <div className="table-wrap" ref={parentRef}>
        <table className="mq bom">
          <thead>
            <tr>
              <th style={{ width: 46 }}>{t('thLevel')}</th>
              <th style={{ width: 142 }}>{t('thCompItem')}</th>
              <th>{t('thCompDesc')}</th>
              <th style={{ width: 110 }}>{t('thK3')}</th>
              <th style={{ width: 58 }}>{t('thUnit')}</th>
              <th style={{ width: 72 }}>{t('thLossRate')}</th>
              <th style={{ width: 58 }}>{t('thQty')}</th>
              <th style={{ width: 70 }}>{t('thRef')}</th>
              <th style={{ width: 70 }}>{t('thStock')}</th>
              <th style={{ width: 56 }}>{t('thAttachment')}</th>
            </tr>
          </thead>
          <tbody>
            {padTop > 0 && <tr aria-hidden="true" style={{ height: padTop }}><td colSpan={10} style={{ padding: 0, border: 0 }} /></tr>}
            {virtualItems.map((vi) => {
              const item = flatItems[vi.index]
              const r = item.row
              const key = item.index
              const expanded = item.type === 'expand'
              if (expanded) return (
                <tr key={vi.key} ref={virtualizer.measureElement} data-index={vi.index} className="mq-expand">
                  <td colSpan={10}>
                    <div className="mq-expand-inner">
                      <div className="mq-expand-line"><strong>{t('asmDesc')}</strong>{v(r.ASSEMBLY_ITEM_DESC)}</div>
                      <div className="mq-expand-line"><strong>{t('bomClass')}</strong>{v(r.BOM_CLASS)}&emsp;<strong>{t('remarks')}</strong>{v(r.COMPONENT_REMARKS)}</div>
                      <div className="mq-expand-line">
                        <strong>{t('rndStock')}</strong>{v(r.DEVELOPMENT_SUB)}&emsp;
                        <strong>{t('trackStock')}</strong>{v(r.TRACK_SUB)}&emsp;
                        <strong>{t('prodOrder')}</strong>{v(r.PRODUCT_ORDER_SUB)}&emsp;
                        <strong>{t('rectifyOrder')}</strong>{v(r.UPDATE_ORDER_SUB)}&emsp;
                        <strong>{t('pickQty')}</strong>{v(r.SHIP_LOT_QTY)}
                      </div>
                      <div className="mq-expand-actions">
                        <Button type="primary" size="small" icon={<Icon name="Tree" size={14} />} onClick={(e) => { e.stopPropagation(); searchBom(String(r.COMPONENT_ITEM ?? '')) }}>{t('viewBomComp')}</Button>
                        <Button type="primary" size="small" icon={<Icon name="File" size={14} />} onClick={(e) => { e.stopPropagation(); searchFile(String(r.COMPONENT_ITEM ?? '')) }}>{t('viewFileComp')}</Button>
                      </div>
                    </div>
                  </td>
                </tr>
              )
              return (
                <Fragment key={vi.key}>
                  <tr
                    ref={virtualizer.measureElement}
                    data-index={vi.index}
                    className="data-row"
                    data-cursor="pointer"
                    onClick={() => toggle(key)}
                    onKeyDown={(e) => rowActivateOnKey(e, () => toggle(key))}
                    tabIndex={0}
                    aria-expanded={expandedKeys.has(key)}
                  >
                    <td>{v(r.BOM_LEVEL)}</td>
                    <td className="td-item">{v(r.COMPONENT_ITEM)}</td>
                    {/* 组件描述列：显译文态且有 AI 译文时显示英文，中文原文收进悬停提示 */}
                    {(() => {
                      const zh = String(r.COMPONENT_ITEM_DESC ?? '')
                      const en = descState.visible ? descState.map[zh] : undefined
                      return (
                        <td className="td-desc" title={en ? `${en}\n${zh}` : zh}>
                          {en ? escapeHtml(en) : v(r.COMPONENT_ITEM_DESC)}
                        </td>
                      )
                    })()}
                    <td>{v(r.K3_ITEM_NUMBER)}</td>
                    <td>{v(r.PRIMARY_UOM_CODE)}</td>
                    <td className="td-qty">{v(r.LOSS_RATE)}</td>
                    <td className="td-qty">{v(r.INVERSE_QUANTITY)}</td>
                    <td>{v(r.COMPONENT_REFERENCE_DESIGNATOR)}</td>
                    <td className="td-qty">{v(r.ON_HAND_QTY)}</td>
                    <td>
                      {r.HAS_FILE
                        ? <span dangerouslySetInnerHTML={{ __html: sanitizeAttachmentHtml(String(r.HAS_FILE), OA_ORIGIN) }} />
                        : '—'}
                    </td>
                  </tr>
                </Fragment>
              )
            })}
            {padBottom > 0 && <tr aria-hidden="true" style={{ height: padBottom }}><td colSpan={10} style={{ padding: 0, border: 0 }} /></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
})
