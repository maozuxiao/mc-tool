import DOMPurify from 'dompurify'
import { fixLinks } from '@shared/query'

/**
 * 净化 OA 返回的附件 HTML（风险面：服务端内容 + dangerouslySetInnerHTML）。
 *
 * 原行为：fixLinks() 只把相对链接补全为绝对地址、给 <a> 加 target/rel，
 * 服务端返回的任何标签/属性（含 <img onerror>、<script>）都会原样注入 DOM。
 * 新行为：保留 fixLinks 的链接修正，再用 DOMPurify 做白名单收敛——
 * 仅允许 <a href/target/rel>，脚本、事件属性、javascript:/data: 等危险协议全部剔除。
 * 正常附件链接的展示与点击行为不变，只是不再有注入面。
 */
export function sanitizeAttachmentHtml(html: string, origin: string): string {
  const withAbsoluteLinks = fixLinks(html || '', origin)
  return DOMPurify.sanitize(withAbsoluteLinks, {
    ALLOWED_TAGS: ['a'],
    ALLOWED_ATTR: ['href', 'target', 'rel'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|\/|#)/i
  })
}

/**
 * 净化 mermaid 生成的 SVG（风险面：模型输出 + dangerouslySetInnerHTML）。
 *
 * 替代手写的 hardenSvg：DOMPurify 内置 SVG 白名单，可覆盖更多危险向量，
 * 包括 foreignObject、<style> 内的 @import/url()、<use href>、SVG 动画/滤镜等。
 * 仅保留绘图需要的标签与属性，危险内容由 DOMPurify 统一剔除。
 */
export function sanitizeMermaidSvg(svg: string): string {
  const cleaned = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    // mermaid 11 即使 htmlLabels:false 仍会生成 foreignObject 包裹的 <span>；
    // 这类 HTML 分支是 XSS 主要来源，直接禁止。style/动画/外部资源同样不需要。
    FORBID_TAGS: [
      'foreignobject', 'script', 'iframe', 'object', 'embed', 'link', 'meta',
      'base', 'form', 'style', 'animate', 'animatemotion', 'animatetransform', 'set'
    ]
  })
  // DOMPurify 不允许 style 标签后，实际 SVG 中的 CSS 均在 style 属性中；
  // 再兜底剥掉 url()/@import 中的危险协议，防止 SVG 内部资源外链。
  return cleaned
    .replace(/@import[^;]*;/gi, '')
    .replace(/url\(\s*['"]?(?:javascript|data:text\/html)[^)]*\)/gi, '')
}
