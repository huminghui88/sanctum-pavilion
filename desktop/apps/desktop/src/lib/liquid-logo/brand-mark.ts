/**
 * 方寸阁「方火」logo 的液态版本贴图。
 *
 * 与 `src/components/brand.tsx` 的 BrandMark 几何完全一致，只是把
 * currentColor 固定成白色、透明底，供距离场预处理使用。尺寸写死为 192，
 * 保证 SVG 在没有布局上下文时也能按预期栅格化。
 */
const BRAND_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="192" height="192" viewBox="0 0 24 24" fill="none"><rect x="3.8" y="3.8" width="16.4" height="16.4" rx="4.2" stroke="#ffffff" stroke-width="1.7"/><path fill="#ffffff" d="M12 7 C12.3 10 13.8 11.5 17 12 C13.8 12.5 12.3 14 12 17 C11.7 14 10.2 12.5 7 12 C10.2 11.5 11.7 10 12 7 Z"/></svg>`

export const BRAND_MARK_DATA_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(BRAND_MARK_SVG)}`
