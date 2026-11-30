import { useRef } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'

/**
 * 表格行虚拟化（1.0.79）。
 *
 * 三张结果表都用「平坦条目」模型：每条数据行是一个条目，展开的详情行是紧随其后的
 * 另一个条目。这样虚拟器只管一维列表，而 DOM 仍是原生 `<table>/<tbody>/<tr>`，
 * 粘性表头、列宽拖拽、键盘焦点全部保持原样（不用 absolute 定位破坏表格布局）。
 *
 * 滚动容器是 `.table-wrap`（自身带 max-height），上下用两个空 `<tr>` 撑出
 * 虚拟总高度，中间的可见条目按 index 渲染。行高用 measureElement 实测，
 * 描述换行 / 展开详情不等高也能对齐。
 */
export function useVirtualRows<T>(options: {
  items: T[]
  getKey: (item: T, index: number) => string | number
  estimateSize: (item: T, index: number) => number
  overscan?: number
}) {
  const parentRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: options.items.length,
    getScrollElement: () => parentRef.current,
    getItemKey: (index) => options.getKey(options.items[index], index),
    estimateSize: (index) => options.estimateSize(options.items[index], index),
    overscan: options.overscan ?? 10,
  })
  return { parentRef, virtualizer }
}
