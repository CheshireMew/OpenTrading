export interface SearchPage {
  path: string
  locale: 'zh-CN' | 'en'
  heading: string
  description: string
  indexable: boolean
  labels: { tools: string; javascript: string; unavailable: string; private: string; back: string }
}
export interface MetadataOptions { origin?: string; publicSite?: boolean }
export const DEFAULT_SITE_ORIGIN: string
export const SOCIAL_IMAGE_PATH: string
export const SEARCH_PAGES: Array<{ path: string; locales: Record<'zh-CN' | 'en', Pick<SearchPage, 'heading' | 'description'>> }>
export const CLIENT_PAGE_PATHS: string[]
export const SEARCH_REDIRECTS: Record<string, string>
export function normalizePagePath(path: string): string
export function resolveSiteOrigin(value?: string): string
export function getSearchPage(path: string, locale?: string, fallbackTitle?: string): SearchPage
export function escapeHtml(value: unknown): string
export function serializeJsonLd(value: unknown): string
export function pageMetadata(current: SearchPage, options?: MetadataOptions): {
  title: string; canonical: string; description: string; robots: string; image: string; locale: string; structuredData: Record<string, unknown> | null
}
export function renderMetadata(current: SearchPage, options?: MetadataOptions): string
export function applyPageMetadata(document: Document, current: SearchPage, options?: MetadataOptions): void
