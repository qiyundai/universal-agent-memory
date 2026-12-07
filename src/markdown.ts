import MarkdownIt from 'markdown-it'
import { recordPath } from './contracts'
import { notionPageId } from './source-contracts'

export const markdownParser = new MarkdownIt({ html: false, linkify: false })

markdownParser.inline.ruler.before('html_inline', 'notion_reference', (state, silent) => {
  if (!state.env?.notionReferences || state.src[state.pos] !== '<') return false
  const tag = state.src.slice(state.pos, state.posMax)
    .match(/^<(?:mention|page|link-preview)(?:[ \t]+[\w-]+="[^"\r\n]*")+[ \t]*\/?>/)?.[0]
  const url = tag?.match(/[ \t]url="([^"]+)"/)?.[1]
  if (!tag || !url) return false
  if (!silent) state.push('notion_reference', '', 0).attrSet('href', url)
  state.pos += tag.length
  return true
})

export function localNotePath(input: string, from: string, wiki: boolean, appendExtension = wiki): string | undefined {
  const href = input.split(/[?#]/, 1)[0]?.trim() ?? ''
  if (!href || href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(href)
  } catch {
    return undefined
  }
  const parts = wiki || decoded.startsWith('/') ? [] : from.split('/').slice(0, -1)
  for (const part of decoded.replace(/^\//, '').split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.length) return undefined
      parts.pop()
    } else {
      parts.push(part)
    }
  }
  let path = parts.join('/')
  if (appendExtension && !path.toLowerCase().endsWith('.md')) path += '.md'
  const valid = recordPath.safeParse(path)
  if (valid.success && valid.data.toLowerCase() !== from.toLowerCase()) return valid.data
  return undefined
}

export function notionLinkPath(href: string): string | undefined {
  const id = /^https:\/\//i.test(href) ? notionPageId(href) : undefined
  return id ? 'https://www.notion.so/' + id : undefined
}

export function linkedPaths(markdown: string, from: string,
  resolve = (href: string, wiki: boolean) => notionLinkPath(href) ?? localNotePath(href, from, wiki),
  notionReferences = false): string[] {
  const paths = new Map<string, string>()
  function add(href: string, wiki: boolean) {
    const path = resolve(href, wiki)
    if (path) paths.set(path.toLowerCase(), path)
  }
  for (const token of markdownParser.parse(markdown, { notionReferences })) {
    for (const item of token.children ?? []) {
      if (item.type === 'link_open' || item.type === 'notion_reference') {
        const href = item.attrGet('href')
        if (typeof href === 'string') add(href, false)
      }
      if (item.type === 'text') {
        for (const match of item.content.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
          add(match[1]?.split('|', 1)[0] ?? '', true)
        }
      }
    }
  }
  return [...paths.values()].slice(0, 40)
}
