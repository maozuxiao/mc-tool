import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { useVirtualRows } from '../hooks/useVirtualRows'
import { extractFileLink, escapeHtml } from '@shared/query'
import { OA_ORIGIN } from '@shared/constants'
import { NoDataState } from './NoDataState'
import { errorMessage } from '../error'

export function FileTable() {
  const t = useStore(s => s.t)
  const fileData = useStore(s => s.fileData)
  const fileQueried = useStore(s => s.fileQueried)
  const [downloading, setDownloading] = useState<string | null>(null)
  // 流式下载进度：主进程选完保存位置后边下边写，这里显示「下载中 42%」
  const [progress, setProgress] = useState<{ received: number; total: number } | null>(null)
  const dlIdRef = useRef('')

  useEffect(() => {
    const off = window.mcApi.onDownloadProgress?.(p => {
      if (!p || p.id !== dlIdRef.current) return
      if (p.error || p.done) { setProgress(null); return }
      setProgress({ received: Number(p.received || 0), total: Number(p.total || 0) })
    })
    return () => { off?.() }
  }, [])

  // 1.0.75：查过规格文件但 0 条 → NO DATA；从未查询 → 保留引导语
  if (!fileData.length) {
    return fileQueried
      ? <NoDataState />
      : <div className="empty-box" dangerouslySetInnerHTML={{ __html: t('emptyFile') }} />
  }

  const rows = fileData

  // 1.0.79 行虚拟化：规格文件表没有展开行，平坦条目即数据行本身
  const { parentRef, virtualizer } = useVirtualRows({
    items: rows,
    getKey: (_item, index) => index,
    estimateSize: () => 36,
  })
  const virtualItems = virtualizer.getVirtualItems()
  const padTop = virtualItems.length ? virtualItems[0].start : 0
  const padBottom = virtualItems.length ? virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1].end : 0

  const handleDownload = async (url: string, text: string, key: string) => {
    const id = `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    dlIdRef.current = id
    setProgress(null)
    setDownloading(key)
    try {
      const res = window.mcApi?.downloadFile
        ? await window.mcApi.downloadFile({ url, filename: text, id })
        : { ok: false, error: 'no ipc' }
      if (!res?.ok) {
        if (res?.error === 'NEED_RELOGIN') {
          void window.mcApi.showMessage({ type: 'warning', message: t('fileNeedLogin') })
        } else if (!res?.canceled) {
          void window.mcApi.showMessage({ type: 'error', message: t('fileDownloadFail', { m: res?.error || 'unknown' }) })
        }
      } else if (res?.renamed) {
        // 目标目录已有同名文件（且可能正被其他程序打开）时主进程已自动改名落盘：
        // 成功依旧不弹「已保存」，但改名必须让用户知道实际文件名，否则回去找不到文件
        void window.mcApi.showMessage({ type: 'info', message: t('downloadRenamed', { p: String(res?.savedPath || '') }) })
      }
    } catch (e: unknown) {
      void window.mcApi.showMessage({ type: 'error', message: t('fileDownloadFail', { m: errorMessage(e) }) })
    } finally {
      setDownloading(null)
    }
  }

  return (
    <div>
      <div className="count-line">
        <span>{t('countFile', { n: rows.length })}</span>
      </div>
      <div className="table-wrap" ref={parentRef}>
        <table className="mq">
          <thead>
            <tr>
              <th className="td-num" style={{ width: 40 }}>#</th>
              <th className="td-item" style={{ width: 160 }}>{t('thItemNo')}</th>
              <th style={{ width: 280 }}>{t('thDesc')}</th>
              <th style={{ width: 240 }}>{t('thFile')}</th>
            </tr>
          </thead>
          <tbody>
            {padTop > 0 && <tr aria-hidden="true" style={{ height: padTop }}><td colSpan={4} style={{ padding: 0, border: 0 }} /></tr>}
            {virtualItems.map((vi) => {
              const r = rows[vi.index]
              const i = vi.index
              const itemNo = String(r.ITEM_NUMBER || r.itemNumber || '')
              const desc = String(r.ITEM_DESC || r.itemDes || '')
              const fileField = r.fileName || r.HAS_FILE || ''
              const link = fileField ? extractFileLink(String(fileField), OA_ORIGIN) : null
              const key = itemNo + '_' + i
              const isBusy = downloading === key
              return (
                <tr key={vi.key} ref={virtualizer.measureElement} data-index={vi.index} className="data-row">
                  <td className="td-num">{i + 1}</td>
                  <td className="td-item">{escapeHtml(itemNo)}</td>
                  <td className="td-desc" title={escapeHtml(desc)}>{escapeHtml(desc)}</td>
                  <td>
                    {link ? (
                      <a
                        href="#"
                        className="file-link"
                        onClick={(e) => { e.preventDefault(); if (!isBusy) handleDownload(link.url, link.text, key) }}
                      >
                        {isBusy
                          ? (progress?.total
                            ? t('downloadingPercent', { p: Math.min(99, Math.round((progress.received / progress.total) * 100)) })
                            : t('downloading'))
                          : link.text}
                      </a>
                    ) : (
                      <span className="no-file">{t('noAttachment')}</span>
                    )}
                  </td>
                </tr>
              )
            })}
            {padBottom > 0 && <tr aria-hidden="true" style={{ height: padBottom }}><td colSpan={4} style={{ padding: 0, border: 0 }} /></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
