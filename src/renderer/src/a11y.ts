import type { KeyboardEvent } from 'react'

/**
 * 可点击 `<tr>` 的键盘访问：Enter / Space 触发与 onClick 相同的动作。
 * 表格行本身不是原生按钮，补上 tabIndex/onKeyDown 才能让键盘用户展开详情。
 */
export function rowActivateOnKey(
  e: KeyboardEvent<HTMLTableRowElement>,
  activate: () => void
): void {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    activate()
  }
}
